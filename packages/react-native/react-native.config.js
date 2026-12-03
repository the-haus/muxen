module.exports = {
  dependency: {
    platforms: {
      android: {
        packageImportPath: "import com.margelo.nitro.ffmpegbindings.FFmpegBindingsPackage;",
        packageInstance: "new FFmpegBindingsPackage()",
      },
      ios: {},
    },
  },
};
