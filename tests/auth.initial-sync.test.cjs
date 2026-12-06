const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(path.join("app", "_layout.tsx"), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function mountRoot(options = {}) {
  let authListener;
  let subscriptions = 0;
  const effects = [];
  const refs = [];
  let hookIndex = 0;
  let effectIndex = 0;
  let segments = options.segments ?? ["(auth)"];
  const calls = { sync: 0, load: 0, replace: [], exchange: 0, me: 0, reset: 0, streakReset: 0 };
  const authState = {
    backendReady: false,
    setFirebaseReady() {},
    setBackendReady(value) { authState.backendReady = value; },
    setUser() {},
    reset() { authState.backendReady = false; calls.reset += 1; },
  };
  const storeState = {
    journals: [{ _id: "cached-entry", title: "Cached" }],
    syncing: false,
    syncError: null,
    reset() { calls.reset += 1; storeState.journals = []; },
    async loadJournals() { calls.load += 1; },
    async syncJournals() {
      calls.sync += 1;
      storeState.syncing = true;
      const result = options.syncResults?.[calls.sync - 1] ?? "ok";
      if (result?.promise) await result.promise;
      storeState.syncError = result === "fail" || result?.fail ? "offline" : null;
      storeState.syncing = false;
    },
  };
  const router = { replace(path) { calls.replace.push(path); } };
  const authApi = {
    onAuthStateChanged(_auth, listener) {
      subscriptions += 1;
      calls.subscriptions = (calls.subscriptions ?? 0) + 1;
      authListener = listener;
      return () => { subscriptions -= 1; };
    },
  };
  const journalHook = (selector) => selector(storeState);
  journalHook.getState = () => storeState;
  const streakState = {
    async hydrate() {}, async reset() { calls.streakReset += 1; }, async bootstrapFromServer() {},
  };
  const streakHook = (selector) => selector(streakState);
  streakHook.getState = () => streakState;
  const imports = {
    react: {
      useEffect(effect, deps) {
        const index = effectIndex++;
        const previous = effects[index];
        const changed = !previous || !deps || !previous.deps ||
          deps.length !== previous.deps.length || deps.some((value, i) => value !== previous.deps[i]);
        if (!changed) return;
        previous?.cleanup?.();
        effects[index] = { deps, cleanup: effect() };
      },
      useRef(initial) {
        const index = hookIndex++;
        if (!refs[index]) refs[index] = { current: initial };
        return refs[index];
      },
    },
    "react/jsx-runtime": { jsx: () => ({}), jsxs: () => ({}), Fragment: "Fragment" },
    "expo-router": { Stack: "Stack", router, useSegments: () => segments },
    "react-native-safe-area-context": { SafeAreaProvider: "SafeAreaProvider" },
    "firebase/auth": authApi,
    "../src/firebase/config": { auth: {} },
    "../src/api/client": {
      async apiPost(url) {
        assert.equal(url, "/auth"); calls.exchange += 1;
        if (options.authDeferred) return options.authDeferred.promise;
        return { token: "new-token" };
      },
      async apiGet(url) {
        if (url === "/me") {
          calls.me += 1;
          if (options.meDeferred) return options.meDeferred.promise;
          if (options.me401 && calls.me === 1) { const error = new Error("expired"); error.status = 401; throw error; }
          if (options.offline) throw new Error("offline");
          return { user: "ok" };
        }
        throw new Error(`unexpected GET ${url}`);
      },
    },
    "../src/store/journalStore": { useJournalStore: journalHook },
    "../src/store/authStore": { useAuthStore: Object.assign((selector) => selector(authState), { getState: () => authState }) },
    "../src/theme": { darkTheme: {}, lightTheme: {} },
    "@react-navigation/native": { ThemeProvider: "ThemeProvider" },
    "../src/store/themeStore": { useThemeStore: (selector) => selector({ theme: "light", hydrate() {} }) },
    "../src/store/streakStore": { useStreakStore: streakHook },
    "@react-native-firebase/crashlytics": {
      getCrashlytics: () => ({}), log() {}, setUserId() {}, setCrashlyticsCollectionEnabled() {},
    },
    "../src/storage/secureStorage": {
      async deleteSecureItem() {},
      async getSecureItem() {
        if (options.tokenDeferred) return options.tokenDeferred.promise;
        return options.noToken ? null : "saved-token";
      },
      async setSecureItem() { calls.tokenWrites = (calls.tokenWrites ?? 0) + 1; },
    },
    "../src/utils/logger": { logDebug() {} },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports,
    require(name) { if (!(name in imports)) throw new Error(`Unexpected import ${name}`); return imports[name]; },
    console, Promise, setTimeout, clearTimeout, __DEV__: true,
  }, { filename: "app/_layout.tsx" });
  const RootLayout = module.exports.default;
  const render = () => { hookIndex = 0; effectIndex = 0; return RootLayout(); };
  render();
  return {
    calls, storeState, router, render,
    get listener() { return authListener; },
    get subscriptions() { return subscriptions; },
    setSegments(value) { segments = value; render(); },
    cleanup() { for (const item of effects) item.cleanup?.(); },
  };
}

const user = { uid: "u1", providerData: [], async getIdToken() { return "firebase-id"; } };

test("validated saved backend session syncs once and route changes keep one auth listener", async () => {
  const app = mountRoot();
  await app.listener(user);
  await flush();
  assert.equal(app.calls.sync, 1);
  assert.equal(app.storeState.syncError, null);
  assert.deepEqual(app.calls.replace, ["/(tabs)"]);
  app.setSegments(["(tabs)"]);
  assert.equal(app.subscriptions, 1);
  assert.equal(app.calls.subscriptions, 1, "navigation must not replace the listener");
  assert.equal(app.calls.sync, 1);
  app.cleanup();
});

test("a failed initial pull retries once, while two failures preserve cached entries and the error", async () => {
  const oneRetry = mountRoot({ syncResults: ["fail", "ok"] });
  await oneRetry.listener(user);
  await flush();
  assert.equal(oneRetry.calls.sync, 2);
  assert.equal(oneRetry.storeState.syncError, null);
  oneRetry.cleanup();

  const bothFail = mountRoot({ syncResults: ["fail", "fail"] });
  await bothFail.listener(user);
  await flush();
  assert.equal(bothFail.calls.sync, 2);
  assert.equal(bothFail.storeState.syncError, "offline");
  assert.equal(bothFail.storeState.journals[0]._id, "cached-entry");
  bothFail.cleanup();
});

test("missing token exchanges then validates before the initial sync; offline validation stays local", async () => {
  const noToken = mountRoot({ noToken: true });
  await noToken.listener(user);
  await flush();
  assert.equal(noToken.calls.exchange, 1);
  assert.equal(noToken.calls.sync, 1);
  noToken.cleanup();

  const offline = mountRoot({ offline: true });
  await offline.listener(user);
  await flush();
  assert.equal(offline.calls.sync, 0);
  assert.equal(offline.storeState.journals[0]._id, "cached-entry");
  assert.deepEqual(offline.calls.replace, ["/(tabs)"]);
  offline.cleanup();
});

test("an expired saved token is refreshed and then kicks off the same initial sync", async () => {
  const app = mountRoot({ me401: true });
  await app.listener(user);
  await flush();
  assert.equal(app.calls.exchange, 1);
  assert.equal(app.calls.me, 2);
  assert.equal(app.calls.sync, 1);
  app.cleanup();
});

test("unverified password login stays behind verification without token exchange or journal sync", async () => {
  const app = mountRoot();
  await app.listener({ ...user, emailVerified: false, providerData: [{ providerId: "password" }] });
  await flush();
  assert.equal(app.calls.exchange, 0);
  assert.equal(app.calls.sync, 0);
  assert.deepEqual(app.calls.replace, ["/(auth)/verify-email"]);
  app.cleanup();
});

test("logout invalidates an in-flight token lookup before it can exchange or sync", async () => {
  const tokenLookup = deferred();
  const app = mountRoot({ tokenDeferred: tokenLookup });
  const login = app.listener(user);
  await flush();
  await app.listener(null);
  tokenLookup.resolve(null);
  await login;
  await flush();
  assert.equal(app.calls.exchange, 0);
  assert.equal(app.calls.tokenWrites ?? 0, 0);
  assert.equal(app.calls.sync, 0);
  assert.ok(app.calls.reset >= 1);
  app.cleanup();
});

test("logout during backend exchange or /me validation cannot mutate session or launch sync", async () => {
  const authResponse = deferred();
  const duringAuth = mountRoot({ noToken: true, authDeferred: authResponse });
  const authLogin = duringAuth.listener(user);
  await flush();
  await duringAuth.listener(null);
  authResponse.resolve({ token: "late-token" });
  await authLogin;
  await flush();
  assert.equal(duringAuth.calls.sync, 0);
  assert.equal(duringAuth.calls.tokenWrites ?? 0, 0);
  assert.equal(duringAuth.storeState.journals.length, 0);
  duringAuth.cleanup();

  const meResponse = deferred();
  const duringMe = mountRoot({ meDeferred: meResponse });
  const meLogin = duringMe.listener(user);
  await flush();
  await duringMe.listener(null);
  meResponse.resolve({ user: "late" });
  await meLogin;
  await flush();
  assert.equal(duringMe.calls.sync, 0);
  assert.equal(duringMe.storeState.journals.length, 0);
  duringMe.cleanup();
});
