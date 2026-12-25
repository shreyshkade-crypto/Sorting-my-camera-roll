import { BrowserSorter } from "./browser-sorter.js";

// The desktop Python version keeps using its original APIs.
window.photoSorter = new BrowserSorter();
await import("./app.js");
