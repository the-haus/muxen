// The threaded build (the one cross-origin isolated pages get), run under Node.
import { conformance } from "../../../conformance/suite.js";
import * as ffmpeg from "../dist/index.js";
import { harness } from "./harness.js";

ffmpeg.configure({ threads: true });
conformance(ffmpeg.default, harness);
