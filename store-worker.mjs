// The store's worker, for a page. It holds the best backing a worker has and answers the page's
// requests for bytes by path. It hashes nothing and decides nothing: the store on the page still
// names every blob by its BLAKE3 label and still refuses bytes that do not hash to it.
import { bestBacking, serveBacking } from "./store.mjs";

// The listener is set before the backing is open, so the page's first request is not lost.
serveBacking(self, bestBacking());
