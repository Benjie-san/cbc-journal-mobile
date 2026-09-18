import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Animated,
  Easing,
  View,
  Text,
  FlatList,
  Modal,
  BackHandler,
  Platform,
  Pressable,
  StyleSheet,
} from "react-native";
import * as Haptics from "expo-haptics";
import { useJournalStore } from "../../src/store/journalStore";
import { useRouter } from "expo-router";
import { useFocusEffect, useTheme } from "@react-navigation/native";
import { apiGet } from "../../src/api/client";
import { usePlanStore } from "../../src/store/planStore";
import { Ionicons } from "@expo/vector-icons";
import ConfirmModal from "../../src/components/ConfirmModal";
import { SafeAreaView } from "react-native-safe-area-context";
import { getPlanDaysByYear, savePlanDays } from "../../src/db/localDb";
import { ACCENT_COLOR } from "../../src/theme";
import { useStreakStore } from "../../src/store/streakStore";

const PLAN_YEARS = [2024, 2025, 2026];
const SERMON_NOTES_LABEL = "Sermon Notes";
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];


const normalizeRef = (value: string) =>
  value.trim().replace(/[\u2013\u2014\u2212]/g, "-").toLowerCase();

const buildSermonNotesRef = (year: number, month: string, date: number) =>
  `${SERMON_NOTES_LABEL} - ${month} ${date}, ${year}`;

export default function JournalListScreen() {
  const router = useRouter();
  const { colors, dark: isDark } = useTheme();
  const {
    journals,
    loadJournals,
    softDelete,
    syncJournals,
    syncing,
    isOnline,
    lastSyncAt,
    syncError,
  } = useJournalStore();
  const selectedYear = usePlanStore((state) => state.selectedYear);
  const hydratePlanYear = usePlanStore((state) => state.hydrate);
  const currentStreak = useStreakStore((state) => state.currentStreak);
  const currentYear = new Date().getFullYear();
  const defaultYear = PLAN_YEARS.includes(currentYear)
    ? currentYear
    : PLAN_YEARS[PLAN_YEARS.length - 1];
  const [todayPassage, setTodayPassage] = useState<{
    verse: string;
    month: string;
    date: number;
    year: number;
  } | null>(null);
  const [todayLoading, setTodayLoading] = useState(false);
  const [todayError, setTodayError] = useState<string | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [statusKind, setStatusKind] = useState<"info" | "offline" | "error">(
    "info"
  );
  const [filterModalOpen, setFilterModalOpen] = useState(false);
  const [sortMode, setSortMode] = useState<"modified" | "created">("modified");
  const [filterMode, setFilterMode] = useState<"all" | "week" | "month" | "year">("month");
  const [confirmMoveId, setConfirmMoveId] = useState<string | null>(null);
  const statusTranslate = useRef(new Animated.Value(-20)).current;
  const statusOpacity = useRef(new Animated.Value(0)).current;
  const statusHeight = useRef(new Animated.Value(0)).current;
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusCacheRef = useRef<string | null>(null);
  const subtleText = isDark ? "#b9c0cf" : "#555";
  const mutedText = isDark ? "#8e95a6" : "#777";
  const chipBackground = isDark ? "#232936" : "#fff";
  const listBackground = isDark ? colors.background : "#f2f2f2";
  const cardBackground = isDark ? colors.card : "#fff";
  const todayCardShadow = isDark
    ? {}
    : {
        shadowColor: "#000",
        shadowOpacity: 0.08,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 3 },
        elevation: 2,
      };

  useFocusEffect(
    useCallback(() => {
      loadJournals();
    }, [loadJournals])
  );

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== "android") return;

      const onBackPress = () => {
        // Home is the root screen after login; consume the event after asking
        // Android to close the app instead of dispatching an unhandled GO_BACK.
        BackHandler.exitApp();
        return true;
      };
      const subscription = BackHandler.addEventListener(
        "hardwareBackPress",
        onBackPress
      );
      return () => subscription.remove();
    }, [])
  );

  const loadTodayPassage = useCallback(async () => {
    setTodayLoading(true);
    setTodayError(null);

    const now = new Date();
    const month = MONTHS[now.getMonth()];
    const date = now.getDate();
    const planYear = PLAN_YEARS.includes(selectedYear)
      ? selectedYear
      : defaultYear;
    let hasCachedMatch = false;

    try {
      const cached = await getPlanDaysByYear(planYear);
      if (cached.length) {
        const cachedToday = cached.find(
          (day) => day.month === month && day.date === date
        );
        if (cachedToday?.verse) {
          setTodayPassage({
            verse: cachedToday.verse,
            month,
            date,
            year: planYear,
          });
          hasCachedMatch = true;
        }
      }

      const monthDays = await apiGet(
        `/reading-plan/${planYear}/${encodeURIComponent(month)}`
      );
      const match = monthDays.find((day: any) => day.date === date);

      if (match?.verse) {
        setTodayPassage({
          verse: match.verse,
          month,
          date,
          year: planYear,
        });
      } else {
        const januaryDays = await apiGet(`/reading-plan/${planYear}/January`);
        const firstDay = januaryDays.find((day: any) => day.date === 1);
        if (firstDay?.verse) {
          setTodayPassage({
            verse: firstDay.verse,
            month: "January",
            date: 1,
            year: planYear,
          });
        }
      }

      const planRows = monthDays.map((day: any) => ({
        year: planYear,
        month,
        date: day.date,
        order: day.order,
        verse: day.verse,
        isSermonNotes: !!day.isSermonNotes,
      }));
      await savePlanDays(planRows);
    } catch (err: any) {
      if (!hasCachedMatch) {
        setTodayPassage(null);
        setTodayError(err?.message ?? "Failed to load today's passage.");
      }
    } finally {
      setTodayLoading(false);
    }
  }, [defaultYear, selectedYear]);

  useFocusEffect(
    useCallback(() => {
      hydratePlanYear(defaultYear, PLAN_YEARS);
      loadTodayPassage();
    }, [defaultYear, hydratePlanYear, loadTodayPassage])
  );


  const getEntryRefKey = useCallback((entry: (typeof journals)[number]) => {
    const rawRef = (entry.scriptureRef ?? "").trim();
    if (!rawRef) return "";
    const lowerRef = rawRef.toLowerCase();
    if (lowerRef === SERMON_NOTES_LABEL.toLowerCase()) {
      const entryDate = entry.createdAt ?? entry.updatedAt;
      if (!entryDate) return lowerRef;
      const date = new Date(entryDate);
      const month = MONTHS[date.getMonth()];
      return normalizeRef(
        buildSermonNotesRef(date.getFullYear(), month, date.getDate())
      );
    }
    return normalizeRef(rawRef);
  }, []);

  const findLatestEntry = useCallback(
    (verse: string, day?: { year: number; month: string; date: number }) => {
      const isSermon = normalizeRef(verse) === SERMON_NOTES_LABEL.toLowerCase();
      const target = isSermon && day
        ? normalizeRef(buildSermonNotesRef(day.year, day.month, day.date))
        : normalizeRef(verse);
      const matches = journals.filter(
        (entry) => getEntryRefKey(entry) === target
      );
      if (!matches.length) return null;
      return matches.sort((a, b) => {
        const aTime = new Date(a.updatedAt || a.createdAt).getTime();
        const bTime = new Date(b.updatedAt || b.createdAt).getTime();
        return bTime - aTime;
      })[0];
    },
    [getEntryRefKey, journals]
  );

  const handleOpen = async (id: string) => {
    try {
      await Haptics.selectionAsync();
    } catch {
      // ignore haptics errors
    }
    router.push({
      pathname: "/journal/edit",
      params: { id },
    });
  };

  const todayEntry = useMemo(() => {
    if (!todayPassage?.verse) return null;
    return findLatestEntry(todayPassage.verse, todayPassage);
  }, [findLatestEntry, todayPassage]);

  const filteredJournals = useMemo(() => {
    const now = new Date();
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - 7);

    const getEntryDate = (entry: typeof journals[number]) => {
      const raw =
        sortMode === "modified"
          ? entry.updatedAt ?? entry.lastSavedAt ?? entry.createdAt
          : entry.createdAt ?? entry.updatedAt ?? entry.lastSavedAt;
      const date = raw ? new Date(raw) : null;
      if (date && !Number.isNaN(date.getTime())) {
        return date;
      }
      return null;
    };

    const getFilterDate = (entry: typeof journals[number]) => {
      const raw = entry.updatedAt ?? entry.lastSavedAt ?? entry.createdAt;
      const date = raw ? new Date(raw) : null;
      if (date && !Number.isNaN(date.getTime())) {
        return date;
      }
      return null;
    };

    const matchesFilter = (entry: typeof journals[number]) => {
      if (filterMode === "all") return true;
      const date = getFilterDate(entry);
      if (!date) return false;
      if (filterMode === "week") {
        return date >= weekStart;
      }
      if (filterMode === "month") {
        return (
          date.getFullYear() === now.getFullYear() &&
          date.getMonth() === now.getMonth()
        );
      }
      return date.getFullYear() === now.getFullYear();
    };

    return journals
      .filter(matchesFilter)
      .sort((a, b) => {
        const dateA = getEntryDate(a)?.getTime() ?? 0;
        const dateB = getEntryDate(b)?.getTime() ?? 0;
        return dateB - dateA;
      });
  }, [filterMode, journals, sortMode]);

  const handleTodayOpen = () => {
    if (!todayPassage?.verse) return;
    const isSermon = normalizeRef(todayPassage.verse) === SERMON_NOTES_LABEL.toLowerCase();
    const ref = isSermon
      ? buildSermonNotesRef(todayPassage.year, todayPassage.month, todayPassage.date)
      : todayPassage.verse;
    if (todayEntry?._id) {
      router.push({
        pathname: "/journal/edit",
        params: { id: todayEntry._id },
      });
      return;
    }
    router.push({
      pathname: "/journal/create",
      params: { scriptureRef: ref, fromBrp: "1" },
    });
  };

  const getStatusMeta = (entry: typeof journals[number]) => {
    const danger = isDark ? "#f97066" : "#a34242";
    const conflict = isDark ? "#f97066" : "#d64545";
    switch (entry.syncStatus) {
      case "pending_create":
      case "pending_update":
        return { icon: "server-outline", color: subtleText, text: "" };
      case "pending_delete":
        return { icon: "trash-outline", color: danger, text: "Pending delete" };
      case "pending_restore":
        return { icon: "refresh-outline", color: mutedText, text: "Pending restore" };
      case "pending_permanent_delete":
        return {
          icon: "trash-bin-outline",
          color: danger,
          text: "Pending removal",
        };
      case "conflict":
        return { icon: "alert-circle-outline", color: conflict, text: "Conflict" };
      default:
        return { icon: "cloud-done-outline", color: ACCENT_COLOR, text: "" };
    }
  };

  const formatTime = (value?: string) => {
    if (!value) return "";
    try {
      return new Date(value).toLocaleString();
    } catch {
      return value;
    }
  };

  const showStatus = useCallback(
    (text: string, kind: "info" | "offline" | "error") => {
      statusCacheRef.current = text;
      if (statusTimerRef.current) {
        clearTimeout(statusTimerRef.current);
      }
      statusTranslate.setValue(-20);
      statusOpacity.setValue(0);
      statusHeight.setValue(0);
      setStatusKind(kind);
      setStatusText(text);
      const easing = Easing.inOut(Easing.ease);
      Animated.timing(statusHeight, {
        toValue: 32,
        duration: 220,
        easing,
        useNativeDriver: false,
      }).start();
      Animated.parallel([
        Animated.timing(statusTranslate, {
          toValue: 0,
          duration: 220,
          easing,
          useNativeDriver: true,
        }),
        Animated.timing(statusOpacity, {
          toValue: 1,
          duration: 220,
          easing,
          useNativeDriver: true,
        }),
      ]).start();

      statusTimerRef.current = setTimeout(() => {
        Animated.timing(statusHeight, {
          toValue: 0,
          duration: 200,
          easing,
          useNativeDriver: false,
        }).start();
        Animated.parallel([
          Animated.timing(statusTranslate, {
            toValue: -20,
            duration: 200,
            easing,
            useNativeDriver: true,
          }),
          Animated.timing(statusOpacity, {
            toValue: 0,
            duration: 200,
            easing,
            useNativeDriver: true,
          }),
        ]).start(() => {
          setStatusText(null);
        });
      }, 2600);
    },
    [statusHeight, statusOpacity, statusTranslate]
  );

  useEffect(() => {
    let nextText: string | null = null;
    let nextKind: "info" | "offline" | "error" = "info";

    if (syncError) {
      nextText =
        syncError.toLowerCase().includes("timed out")
          ? "Request timed out"
          : syncError;
      nextKind = "error";
    } else if (!isOnline) {
      nextText = "Offline mode";
      nextKind = "offline";
    } else if (lastSyncAt) {
      nextText = `Last sync: ${formatTime(lastSyncAt)}`;
      nextKind = "info";
    }

    if (!nextText || statusCacheRef.current === nextText) return;
    showStatus(nextText, nextKind);
  }, [
    isOnline,
    lastSyncAt,
    showStatus,
    syncError,
  ]);

  useEffect(() => {
    return () => {
      if (statusTimerRef.current) {
        clearTimeout(statusTimerRef.current);
      }
    };
  }, []);

  const confirmSoftDelete = (id: string) => {
    setConfirmMoveId(id);
  };

  const statusBackground =
    statusKind === "error"
      ? isDark
        ? "#3a1f1f"
        : "#fdecea"
      : statusKind === "offline"
      ? isDark
        ? "#1c1f27"
        : "#f2f2f2"
      : isDark
      ? "#1c2333"
      : "#eef2ff";

  const statusTextColor =
    statusKind === "error" ? (isDark ? "#f97066" : "#b42318") : colors.text;

  return (
    <SafeAreaView
      edges={["top"]}
      style={[styles.container, { backgroundColor: listBackground }]}
    >
      <FlatList
        data={filteredJournals}
        keyExtractor={(item) => item._id}
        contentContainerStyle={{ paddingBottom: 100 }}
        showsVerticalScrollIndicator={false}
        refreshing={syncing}
        onRefresh={syncJournals}
        ListEmptyComponent={
          <Text style={[styles.empty, { color: mutedText }]}>
            No journal entries yet.
          </Text>
        }
        ListHeaderComponent={
          <View style={[styles.header,]}>
            
            <View
              style={[
                styles.todayCard,
                { backgroundColor: cardBackground, gap: 10 },
                todayCardShadow,
              ]}
            >
              <View style={styles.todayRow}>

                <View style={styles.todayInfo}>
                  <Text style={[styles.todayTitle, { color: colors.text }]}>
                    Today&apos;s Passage
                  </Text>
                  {todayLoading ? (
                    <Text style={[styles.todaySubtle, { color: mutedText }]}>
                      Loading passage...
                    </Text>
                  ) : todayError ? (
                    <Text style={styles.todayError}>{todayError}</Text>
                  ) : todayPassage ? (
                    <>
                      <Text style={[styles.todayVerse, { color: colors.text }]}>
                        {todayPassage.verse}
                      </Text>
                      <Text style={[styles.todayDate, { color: mutedText }]}>
                        {todayPassage.month} {todayPassage.date}, {todayPassage.year}
                      </Text>
                    </>
                  ) : (
                    <Text style={[styles.todaySubtle, { color: mutedText }]}>
                      No passage available.
                    </Text>
                  )}
                </View>
                  <View >
                    <View style={[styles.streakRow]}>
                      <View style={[styles.streakPill, { backgroundColor: cardBackground }]}>
            
                        <Text style={[styles.streakValue, { color: colors.text }]}>
                          {currentStreak}
                        </Text>
                        <Ionicons name="flame-outline" size={18} color={ACCENT_COLOR} />
                      </View>
                    </View>

                    <Pressable
                      style={[
                        styles.todayButton,
                        !todayPassage && styles.todayButtonDisabled,
                      ]}
                      onPress={handleTodayOpen}
                      disabled={!todayPassage}
                    >
                      {todayEntry ? (
                        <Ionicons name="checkmark" size={16} color="#fff" />
                      ) : null}
                      <Text style={styles.todayButtonText}>
                        {todayEntry ? "Entry Added" : "Add Entry"}
                      </Text>
                    </Pressable>
                  </View>
                  
              </View>
            </View>
            {statusText ? (
              <Animated.View
                style={{
                  height: statusHeight,
                  marginTop: statusHeight.interpolate({
                    inputRange: [0, 32],
                    outputRange: [0, 6],
                  }),
                  overflow: "hidden",
                }}
              >
                <Animated.View
                  style={[
                    styles.statusBanner,
                    { backgroundColor: statusBackground },
                    {
                      transform: [{ translateY: statusTranslate }],
                      opacity: statusOpacity,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.statusBannerText,
                      { color: statusTextColor },
                    ]}
                  >
                    {statusText}
                  </Text>
                </Animated.View>
              </Animated.View>
            ) : null}
            <View style={styles.recentRow}>
              <Text style={[styles.recentTitle, { color: colors.text }]}>
                Recent Entries
              </Text>
              <Pressable
                style={[
                  styles.recentAction,
                  { backgroundColor: cardBackground },
                ]}
                onPress={() => setFilterModalOpen(true)}
                accessibilityRole="button"
                accessibilityLabel="Sort and filter"
              >
                <Ionicons name="options-outline" size={16} color={colors.text} />
              </Pressable>
            </View>
          </View>
        }
        renderItem={({ item }) => (
          <Pressable
            style={[styles.card, { backgroundColor: cardBackground, margin: 6 }]}
            onPress={() => handleOpen(item._id)}
            onLongPress={() => confirmSoftDelete(item._id)}
          >
            <View style={[styles.statusChipFloating, { backgroundColor: chipBackground }]}>
              {(() => {
                const meta = getStatusMeta(item);
                return (
                  <>
                    <Ionicons
                      name={meta.icon as any}
                      size={14}
                      color={meta.color}
                    />
                    {meta.text ? (
                      <Text style={[styles.syncStatus, { color: meta.color }]}>
                        {meta.text}
                      </Text>
                    ) : null}
                  </>
                );
              })()}
            </View>
            <Text style={[styles.title, { color: colors.text }]}>
              {item.title || "Untitled Entry"}
            </Text>
            {item.scriptureRef ? (
              <Text style={[styles.scriptureRef, { color: subtleText }]}>
                {item.scriptureRef}
              </Text>
            ) : null}
            {item.tags?.length ? (
              <Text style={styles.tagsLine}>{item.tags.join(", ")}</Text>
            ) : null}
            {item.lastSavedAt ? (
              <Text style={[styles.lastSavedAt, { color: mutedText }]}>
                {formatTime(item.lastSavedAt)}
              </Text>
            ) : null}
          </Pressable>
        )}
      />
      <Modal
        visible={filterModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setFilterModalOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: cardBackground }]}>
            <Text style={[styles.modalTitle, { color: colors.text }]}>
              Sort & Filter
            </Text>
            <Text style={[styles.modalSectionTitle, { color: colors.text }]}>
              Sort by
            </Text>
            <View style={styles.modalRow}>
              <Pressable
                style={[
                  styles.modalChip,
                  sortMode === "modified" && styles.modalChipActive,
                ]}
                onPress={() => setSortMode("modified")}
              >
                <Text
                  style={[
                    styles.modalChipText,
                    sortMode === "modified" && styles.modalChipTextActive,
                  ]}
                >
                  Modified time
                </Text>
              </Pressable>
              <Pressable
                style={[
                  styles.modalChip,
                  sortMode === "created" && styles.modalChipActive,
                ]}
                onPress={() => setSortMode("created")}
              >
                <Text
                  style={[
                    styles.modalChipText,
                    sortMode === "created" && styles.modalChipTextActive,
                  ]}
                >
                  Created time
                </Text>
              </Pressable>
            </View>
            <Text style={[styles.modalSectionTitle, { color: colors.text }]}>
              Filter
            </Text>
            <View style={styles.modalRow}>
              {[
                { key: "all", label: "All" },
                { key: "week", label: "Week" },
                { key: "month", label: "Month" },
                { key: "year", label: "Year" },
              ].map((option) => (
                <Pressable
                  key={option.key}
                  style={[
                    styles.modalChip,
                    filterMode === option.key && styles.modalChipActive,
                  ]}
                  onPress={() =>
                    setFilterMode(option.key as typeof filterMode)
                  }
                >
                  <Text
                    style={[
                      styles.modalChipText,
                      filterMode === option.key && styles.modalChipTextActive,
                    ]}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              ))}
            </View>
            <Pressable
              style={styles.modalClose}
              onPress={() => setFilterModalOpen(false)}
            >
              <Text style={[styles.modalCloseText, { color: colors.text }]}>
                Close
              </Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <ConfirmModal
        visible={!!confirmMoveId}
        title="Move to trash?"
        message="You can restore this entry later."
        cancelText="Cancel"
        confirmText="Move"
        destructive
        onCancel={() => setConfirmMoveId(null)}
        onConfirm={() => {
          if (confirmMoveId) {
            softDelete(confirmMoveId);
          }
          setConfirmMoveId(null);
        }}
      />

      {/* Floating Create Button */}
      <Pressable
        style={styles.fab}
        onPress={() => router.push("/journal/create")}
      >
        <Ionicons name="add" size={28} color="#fff" />
      </Pressable>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, },
  header: { marginBottom: 6, gap: 8 },
  recentRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: 8,
    paddingRight: 4,
    marginTop: 2,
    marginBottom: 0,
  },
  recentTitle: { fontSize: 18, fontWeight: "700" },
  recentAction: {
    width: 32,
    height: 32,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  streakRow: {
    alignItems: "flex-end",
  },
  streakPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  streakValue: { fontSize: 16, fontWeight: "700" },
  todayCard: {
    paddingHorizontal: 14,
    paddingTop: 18,
    paddingBottom: 18,
    gap: 8,
  },
  todayRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
  },
  todayInfo: { flex: 1 },
  todayTitle: { fontSize: 16, fontWeight: "600" },
  todayVerse: { fontSize: 14, marginTop: 4 },
  todayDate: { fontSize: 12, marginTop: 2 },
  todaySubtle: { fontSize: 13, marginTop: 4 },
  todayError: { fontSize: 13, color: "#d64545", marginTop: 4 },
  todayButton: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: ACCENT_COLOR,
  },
  todayButtonDisabled: { backgroundColor: "#9db5ee" },
  todayButtonText: { color: "#fff", fontWeight: "600" },
  statusBanner: {
    alignSelf: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    marginTop: 6,
  },
  statusBannerText: {
    fontSize: 12,
    fontWeight: "600",
    textAlign: "center",
  },
  card: {
    padding: 16,
    borderRadius: 12,
    marginBottom: 6,
    position: "relative",
  },
  title: { fontSize: 16, fontWeight: "600" },
  scriptureRef: { marginTop: 6 },
  tagsLine: { marginTop: 4, color: ACCENT_COLOR, fontSize: 12 },
  statusChipFloating: {
    position: "absolute",
    top: 10,
    right: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
  },
  syncStatus: { fontSize: 12, color: "#555" },
  lastSavedAt: { fontSize: 12, marginTop: 6, alignSelf: "flex-end" },
  preview: { marginTop: 6 },
  empty: { textAlign: "center", marginTop: 40 },
  fab: {
    position: "absolute",
    right: 20,
    bottom: 20,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: ACCENT_COLOR,
    justifyContent: "center",
    alignItems: "center",
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.35)",
    justifyContent: "center",
    padding: 20,
  },
  modalCard: {
    borderRadius: 14,
    padding: 16,
    gap: 12,
  },
  modalTitle: { fontSize: 18, fontWeight: "700" },
  modalSectionTitle: { fontSize: 14, fontWeight: "600" },
  modalRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  modalChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderColor: "#d0d0d0",
  },
  modalChipActive: {
    backgroundColor: ACCENT_COLOR,
    borderColor: ACCENT_COLOR,
  },
  modalChipText: { fontSize: 12, color: "#333", fontWeight: "600" },
  modalChipTextActive: { color: "#fff" },
  modalClose: {
    alignSelf: "flex-end",
    paddingVertical: 6,
  },
  modalCloseText: { fontSize: 14, fontWeight: "600" },
});
