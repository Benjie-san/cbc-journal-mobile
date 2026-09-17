module.exports = ({ config }) => {
  const apiBaseUrl = process.env.EXPO_PUBLIC_API_BASE_URL ?? "";
  const usesCleartextTraffic = apiBaseUrl.startsWith("http://");

  const plugins = (config.plugins ?? []).map((plugin) => {
    if (!Array.isArray(plugin) || plugin[0] !== "expo-build-properties") {
      return plugin;
    }

    const options = plugin[1] ?? {};
    return [
      plugin[0],
      {
        ...options,
        android: {
          ...(options.android ?? {}),
          usesCleartextTraffic,
        },
      },
    ];
  });

  return {
    ...config,
    android: {
      ...config.android,
      googleServicesFile:
        process.env.GOOGLE_SERVICES_JSON ?? "./google-services.json",
    },
    plugins,
  };
};

