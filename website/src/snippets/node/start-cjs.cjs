// CommonJS works too.
const { probe } = require("@muxen/node");

probe("in.mov").then((info) => console.log(info.duration));
