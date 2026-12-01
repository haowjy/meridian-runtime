import { parentPort, workerData } from "node:worker_threads";
import { type ExtractRequest, extractHtml } from "./extract.js";

parentPort?.postMessage(extractHtml(workerData as ExtractRequest));
