const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const clone = (value) => JSON.parse(JSON.stringify(value));
const compile = (file) => ts.transpileModule(fs.readFileSync(file, "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;
const editorCode = compile("app/journal/editor.tsx");
const storeCode = compile("src/store/journalStore.ts");
const fixture = () => ({
  _id: "server-editor", localId: "local-editor", serverId: "server-editor",
  title: "Original title", scriptureRef: "John 1:1", tags: ["test"],
  content: { question: "Question text", observation: "Original observation", application: "", prayer: "" },
  deleted: false, version: 3, localRevision: 0, syncStatus: "synced",
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
  lastSavedAt: "2026-12-01T00:00:00Z",
});

function harness(options = {}) {
  let dirty = false;
  let cursor = 0;
  let effects = [];
  let tree;
  let nextTimer = 0;
  const slots = [];
  const timers = new Map();
  const appListeners = new Set();
  const backListeners = new Set();
  const rows = new Map();
  const writes = [];
  const navigation = [];
  if (options.loaded !== false) rows.set("local-editor", fixture());
  const fakeSetTimeout = (fn) => { timers.set(++nextTimer, fn); return nextTimer; };
  const fakeClearTimeout = (id) => timers.delete(id);
  const loadModule = (code, imports) => {
    const module = { exports: {} };
    vm.runInNewContext(code, {
      module, exports: module.exports, console, Date, Promise,
      setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
      require(name) {
        if (name.startsWith("../../assets/bible/")) return 1;
        if (!(name in imports)) throw new Error(`Unexpected import: ${name}`);
        return imports[name];
      },
    });
    return module.exports;
  };
  const db = {
    async updateLocalJournal(id, fields, syncStatus) {
      const previous = rows.get(id);
      if (!previous) return;
      const next = {
        ...previous, ...fields, syncStatus,
        localRevision: previous.localRevision + 1,
        updatedAt: "2026-12-06T00:00:00Z", lastSavedAt: "2026-12-06T00:00:00Z",
      };
      writes.push(clone(next)); rows.set(id, next); return clone(next);
    },
    async updateLocalJournalPassageRef(id, passageRef) {
      const previous = rows.get(id);
      if (previous) rows.set(id, { ...previous, passageRef });
    },
  };
  const api = {
    async apiGet() { throw new Error("Unexpected network read"); },
    async apiPost() { throw new Error("Unexpected network write"); },
  };
  const { useJournalStore } = loadModule(storeCode, {
    zustand: { create(initialize) {
      let state;
      const get = () => state;
      const set = (update) => {
        state = { ...state, ...(typeof update === "function" ? update(state) : update) };
        dirty = true;
      };
      state = initialize(set, get);
      return Object.assign((selector) => selector ? selector(state) : state, { getState: get, setState: set });
    } },
    "../api/client": api,
    "../firebase/config": { auth: { currentUser: null } },
    "../db/localDb": db,
    "./streakStore": { useStreakStore: { getState: () => ({}) } },
    "../storage/secureStorage": {},
  });
  useJournalStore.setState({ journals: [...rows.values()].map(clone) });

  const changed = (before, after) => !before || after.some((value, i) => !Object.is(value, before[i]));
  const react = {
    useRef(initial) { const i = cursor++; slots[i] ??= { current: initial }; return slots[i]; },
    useState(initial) {
      const i = cursor++;
      slots[i] ??= { value: typeof initial === "function" ? initial() : initial };
      return [slots[i].value, (next) => {
        const value = typeof next === "function" ? next(slots[i].value) : next;
        if (!Object.is(value, slots[i].value)) { slots[i].value = value; dirty = true; }
      }];
    },
    useMemo(fn, deps) {
      const i = cursor++;
      if (changed(slots[i]?.deps, deps)) slots[i] = { deps, value: fn() };
      return slots[i].value;
    },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
    useEffect(fn, deps) {
      const i = cursor++;
      if (changed(slots[i]?.deps, deps)) effects.push(() => {
        slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() };
      });
    },
  };
  const native = Object.fromEntries([
    "ActivityIndicator", "KeyboardAvoidingView", "Modal", "Pressable", "ScrollView", "Text", "TextInput", "View",
  ].map(name => [name, name]));
  native.StyleSheet = { create: value => value };
  native.Platform = { OS: "android" };
  native.useWindowDimensions = () => ({ height: 800, width: 400 });
  native.Alert = { alert() {} };
  const listener = set => ({ addEventListener(_, fn) {
    set.add(fn); return { remove() { set.delete(fn); } };
  } });
  native.AppState = listener(appListeners);
  native.BackHandler = listener(backListeners);
  const router = { canGoBack: () => true, back: () => navigation.push("back"), replace: value => navigation.push(value) };
  const { default: Editor } = loadModule(editorCode, {
    react, "react/jsx-runtime": { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    "react-native": native,
    "../../src/store/journalStore": { useJournalStore },
    "expo-router": { useRouter: () => router },
    "react-native-safe-area-context": { SafeAreaView: "SafeAreaView" },
    "../../src/api/client": api,
    "../../src/theme": { ACCENT_COLOR: "blue" },
    "@react-navigation/native": {
      useTheme: () => ({ colors: { text: "black", background: "white" }, dark: false }),
      useFocusEffect: fn => react.useEffect(fn, [fn]),
    },
    "@expo/vector-icons": { Ionicons: "Ionicons" },
    "expo-clipboard": {}, "expo-asset": {},
  });
  function render(runEffects = true) {
    let iterations = 0;
    do {
      assert.ok(iterations++ < 20, "editor render should settle");
      dirty = false; cursor = 0; effects = [];
      tree = Editor({ mode: "edit", id: "server-editor" });
      if (runEffects) effects.forEach(fn => fn());
    } while (runEffects && dirty);
  }
  function nodes(node) {
    if (Array.isArray(node)) return node.flatMap(item => nodes(item));
    if (!node || typeof node !== "object") return [];
    return [node, ...nodes(node.props?.children)];
  }
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); render(); };
  render(options.effects !== false);
  return {
    rows, writes, navigation, store: useJournalStore,
    change(placeholder, value) {
      const input = nodes(tree).find(node => node.type === "TextInput" && node.props.placeholder === placeholder);
      assert.ok(input, `Missing input ${placeholder}`); input.props.onChangeText(value); render();
    },
    async flushAutosave() {
      const pending = [...timers.values()]; timers.clear();
      for (const fn of pending) await fn();
      await settle();
    },
    async background() { appListeners.forEach(fn => fn("background")); await settle(); },
    async back() {
      const button = nodes(tree).find(node => node.type === "Pressable" && nodes(node).some(child => child.type === "Ionicons" && child.props.name === "chevron-back"));
      button.props.onPress(); await settle();
    },
    remoteUpdate(fields) {
      const previous = rows.get("local-editor");
      const next = { ...previous, ...fields, version: previous.version + 1 };
      rows.set("local-editor", next); useJournalStore.setState({ journals: [clone(next)] }); render();
    },
  };
}

test("reading, backgrounding and closing an untouched entry never writes or fills its passage fallback", async () => {
  const h = harness();
  const before = clone(h.rows.get("local-editor"));
  await h.background(); await h.back();
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.rows.get("local-editor"), before);
});

test("an editor closed before local initialization cannot overwrite an entry with blank fields", async () => {
  const h = harness({ effects: false });
  const before = clone(h.rows.get("local-editor"));
  await h.back();
  assert.equal(h.writes.length, 0);
  assert.deepEqual(h.rows.get("local-editor"), before);
});

test("quick edits to multiple fields survive the shared autosave debounce without exiting", async () => {
  const h = harness();
  h.change("What is the title?", "Edited title");
  h.change("What are your observations?", "Edited observation");
  h.change("Tags (comma-separated)", "first, second");
  await h.flushAutosave();
  const entry = h.rows.get("local-editor");
  assert.equal(entry.title, "Edited title");
  assert.equal(entry.content.observation, "Edited observation");
  assert.deepEqual(clone(entry.tags), ["first", "second"]);
  assert.equal(h.writes.length, 1);
});

test("reverting an autosaved edit back to its original text remains an intentional edit", async () => {
  const h = harness();
  h.change("What is the title?", "Temporary title"); await h.flushAutosave();
  h.change("What is the title?", "Original title"); await h.back(); await h.flushAutosave();
  assert.equal(h.rows.get("local-editor").title, "Original title");
});

test("untouched stale form fields cannot overwrite a remote update on exit or a different-field edit", async () => {
  const h = harness();
  h.remoteUpdate({ title: "Other device title", content: { ...fixture().content, prayer: "Other device prayer" } });
  await h.background();
  assert.equal(h.writes.length, 0);
  h.change("What are your observations?", "My observation"); await h.flushAutosave(); await h.back();
  const entry = h.rows.get("local-editor");
  assert.equal(entry.title, "Other device title");
  assert.equal(entry.content.prayer, "Other device prayer");
  assert.equal(entry.content.observation, "My observation");
});
