import { useEffect, useRef } from "react";
import { Stack, router, useSegments } from "expo-router";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { onAuthStateChanged, type User } from "firebase/auth";
import { auth } from "../src/firebase/config";
import { apiGet, apiPost } from "../src/api/client";
import { useJournalStore } from "../src/store/journalStore";
import { useAuthStore } from "../src/store/authStore";
import { ThemeProvider } from "@react-navigation/native";
import { darkTheme, lightTheme } from "../src/theme";
import { useThemeStore } from "../src/store/themeStore";
import { useStreakStore } from "../src/store/streakStore";
import {
  getCrashlytics,
  log as logCrash,
  setUserId,
  setCrashlyticsCollectionEnabled,
} from "@react-native-firebase/crashlytics";
import {
  deleteSecureItem,
  getSecureItem,
  setSecureItem,
} from "../src/storage/secureStorage";
import { logDebug } from "../src/utils/logger";

export default function RootLayout() {
  const resetStore = useJournalStore((state) => state.reset);
  const setFirebaseReadyStore = useAuthStore((state) => state.setFirebaseReady);
  const setBackendReady = useAuthStore((state) => state.setBackendReady);
  const setUser = useAuthStore((state) => state.setUser);
  const resetAuth = useAuthStore((state) => state.reset);
  const theme = useThemeStore((state) => state.theme);
  const hydrateTheme = useThemeStore((state) => state.hydrate);
  const hydrateStreak = useStreakStore((state) => state.hydrate);
  const segments: readonly string[] = useSegments();
  const inAuthGroup = segments[0] === "(auth)";
  const isLegal = segments[0] === "legal";
  const isVerifyScreen = inAuthGroup && segments[1] === "verify-email";
  const isRoot = segments.length === 0 || segments[0] === "index";
  const routeRef = useRef({ inAuthGroup, isLegal, isVerifyScreen, isRoot });
  routeRef.current = { inAuthGroup, isLegal, isVerifyScreen, isRoot };
  const OFFLINE_TIMEOUT_MS = 6000;

  useEffect(() => {
    const crash = getCrashlytics();
    setCrashlyticsCollectionEnabled(crash, !__DEV__);
  }, []);

  useEffect(() => {
    hydrateTheme();
    hydrateStreak();
  }, [hydrateTheme, hydrateStreak]);

  useEffect(() => {
    let authEvent = 0;
    let active = true;
    const exchangeBackendToken = async (
      firebaseUser: User,
      isCurrent: () => boolean
    ) => {
      logCrash(getCrashlytics(), "Auth: exchange backend token");
      const idToken = await firebaseUser.getIdToken(true);
      if (!isCurrent()) return null;
      const data = await apiPost(
        "/auth",
        { idToken },
        false,
        OFFLINE_TIMEOUT_MS
      );
      if (!isCurrent()) return null;
      const token = data?.token;
      if (!token) return null;
      await setSecureItem("backendToken", token);
      if (!isCurrent()) return null;
      return token;
    };

    const runInitialJournalSync = async (isCurrent: () => boolean) => {
      if (!isCurrent() || !useAuthStore.getState().backendReady) return;
      // Concurrent callers share and await the store's in-flight sync attempt.
      await useJournalStore.getState().syncJournals();
      if (!isCurrent() || !useAuthStore.getState().backendReady) return;
      if (useJournalStore.getState().syncError) {
        // The sync action records transport failures in state instead of rejecting.
        // One bounded retry handles short startup/network races without a loop.
        if (useJournalStore.getState().syncing || !useAuthStore.getState().backendReady) return;
        await useJournalStore.getState().syncJournals();
      }
    };

    // 1. Wait for Firebase to initialize
    const unsub = onAuthStateChanged(auth, async (user) => {
      const thisEvent = ++authEvent;
      const isCurrent = () => active && thisEvent === authEvent;
      logDebug("FIREBASE AUTH STATE:", user ? "LOGGED IN" : "LOGGED OUT");
      setFirebaseReadyStore(true);
      setUser(user);
      if (user?.uid) {
        setUserId(getCrashlytics(), user.uid);
        logCrash(getCrashlytics(), "Auth: user signed in");
      } else {
        logCrash(getCrashlytics(), "Auth: user signed out");
      }

      if (!user) {
        resetStore();
        await useStreakStore.getState().reset();
        if (!isCurrent()) return;
        resetAuth();
        await deleteSecureItem("backendToken");
        if (!isCurrent()) return;
        if (isCurrent() && !routeRef.current.inAuthGroup && !routeRef.current.isLegal) {
          router.replace("/(auth)");
        }
        return;
      }

      const isPasswordUser = user.providerData.some(
        (provider) => provider.providerId === "password"
      );
      if (isPasswordUser && !user.emailVerified) {
        setBackendReady(false);
        logCrash(getCrashlytics(), "Auth: email not verified");
        if (isCurrent() && !routeRef.current.isVerifyScreen) {
          router.replace("/(auth)/verify-email");
        }
        return;
      }

      try {
        await useJournalStore.getState().loadJournals();
      } catch (err) {
        logDebug("Failed to load journals on login:", err);
      }
      if (!isCurrent()) return;

      // 2. Check backend token
      let token = await getSecureItem("backendToken");
      if (!isCurrent()) return;
      logDebug("LOADED backendToken:", token ? "present" : "missing");

      if (!token) {
        logDebug("No backend token -> exchanging with /auth");
        try {
          token = await exchangeBackendToken(user, isCurrent);
        } catch (err) {
          logDebug("Backend token exchange failed:", err);
          logCrash(getCrashlytics(), "Auth: backend token exchange failed");
        }
        if (!isCurrent()) return;
        if (!token) {
          resetStore();
          resetAuth();
          router.replace("/(auth)");
          return;
        }
      }

      // 3. Validate backend session with /me
      try {
        const me = await apiGet("/me", true, OFFLINE_TIMEOUT_MS);
        if (!isCurrent()) return;
        logDebug("SESSION RESTORED");
        logCrash(getCrashlytics(), "Auth: session restored");

        await useStreakStore.getState().bootstrapFromServer(me);
        if (!isCurrent()) return;
        setBackendReady(true);
        void runInitialJournalSync(isCurrent).catch((syncErr) => {
          logDebug("Initial sync failed:", syncErr);
          logCrash(getCrashlytics(), "Sync: initial sync failed");
        });
        if (routeRef.current.inAuthGroup || routeRef.current.isRoot) {
          router.replace("/(tabs)");
        }
      } catch (err) {
        if (!isCurrent()) return;
        const status = (err as any)?.status;
        if (status === 401 || status === 403) {
          logDebug("Backend session invalid -> retry /auth");
          logCrash(getCrashlytics(), "Auth: backend session invalid");
          try {
            await exchangeBackendToken(user, isCurrent);
            if (!isCurrent()) return;
            const me = await apiGet("/me", true, OFFLINE_TIMEOUT_MS);
            if (!isCurrent()) return;
            await useStreakStore.getState().bootstrapFromServer(me);
            if (!isCurrent()) return;
            setBackendReady(true);
            void runInitialJournalSync(isCurrent).catch((syncErr) => {
              logDebug("Initial sync failed:", syncErr);
              logCrash(getCrashlytics(), "Sync: initial sync failed");
            });
            if (routeRef.current.inAuthGroup || routeRef.current.isRoot) {
              router.replace("/(tabs)");
            }
          } catch (retryErr) {
            if (!isCurrent()) return;
            logDebug("Backend session restore failed:", retryErr);
            logCrash(getCrashlytics(), "Auth: backend restore failed");
            resetStore();
            resetAuth();
            await deleteSecureItem("backendToken");
            if (!isCurrent()) return;
            if (!routeRef.current.inAuthGroup) {
              router.replace("/(auth)");
            }
          }
        } else {
          if (!isCurrent()) return;
          logDebug("Backend unreachable, entering offline mode");
          logCrash(getCrashlytics(), "Network: backend unreachable");
          setBackendReady(false);
          if (routeRef.current.inAuthGroup || routeRef.current.isRoot) {
            router.replace("/(tabs)");
          }
        }
      }
    });

    return () => {
      active = false;
      authEvent += 1;
      unsub();
    };
  }, [resetAuth, resetStore, setBackendReady, setFirebaseReadyStore, setUser]);

  const navTheme = theme === "dark" ? darkTheme : lightTheme;

  return (
    <SafeAreaProvider>
      <ThemeProvider value={navTheme}>
        <Stack
          screenOptions={{ headerShown: false }}
          initialRouteName="index"
        />
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
