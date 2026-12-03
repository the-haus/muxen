// Bundles the conformance fixtures (video, audio, and a garbage file) as assets.
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
config.resolver.assetExts.push("mkv", "webm", "mov", "opus", "flac", "bin", "m4a", "wav", "mp3");
module.exports = config;
