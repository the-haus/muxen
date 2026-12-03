// CommonJS works too.
const { probe } = require("@ffmpeg-bindings/node");

probe("in.mov").then((info) => console.log(info.duration));
