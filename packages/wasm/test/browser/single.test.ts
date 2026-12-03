import { conformance } from "../../../../conformance/suite.js";
import * as ffmpeg from "../../dist/index.js";
import { harness } from "./harness.js";

ffmpeg.configure({ threads: false });
conformance(ffmpeg.default, harness);
