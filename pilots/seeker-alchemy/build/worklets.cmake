# Match the installed Worklets and Reanimated native consumer target.
cmake_language(DEFER CALL target_compile_definitions expo-modules-worklets PRIVATE "WORKLETS_STABLE_API_TARGET=\"0.14.0\"")
