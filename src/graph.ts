import type { SymbolNode, Edge } from "./symbols.js";
import type { Endpoint, Outbound, Link } from "./api.js";
import type { Topic, Sink, Source } from "./pipeline.js";

/**
 * The graph, as a shape.
 *
 * Separated from the builder so that asking a question does not require importing the thing
 * that constructs answers. `query.ts` importing `build.ts` for a type was backwards: a reader
 * following the dependencies saw the query layer reaching into the indexer, and anyone adding
 * a query had to understand the build to use its types.
 *
 * Everything here is data. No function in this file does anything.
 */
export interface SymbolGraph {
  version: 1;
  builtAt: string;
  nodes: SymbolNode[];
  edges: Edge[];
  /**
   * Per-language file counts, so a repo that parsed nothing says so instead of looking fine.
   *
   * `claimsSymbols` is false for an extension that has no symbol extractor BY DESIGN — a
   * `.sql` file is read for its tables and declares no functions. Without it, "0/310" reads
   * as 310 failures when nothing failed, which is the same disclosure bug as a silent cap,
   * pointed the other way.
   */
  coverage: Record<string, { files: number; parsed: number; calls: number; claimsSymbols: boolean }>;
  /** Call sites by how they resolved. Never guessed — see `resolveEdges`. */
  calls: {
    resolved: number; ambiguous: number; external: number; crossRepo: number;
    /** Method calls whose receiver was never identified — see Resolution.unknownReceiver. */
    unknownReceiver?: number;
    /** Calls to a name the caller's own file binds — see Resolution.shadowed. */
    shadowed?: number;
  };
  /** Routes each service serves. */
  endpoints: Endpoint[];
  /** HTTP calls each service makes. */
  outbound: Outbound[];
  /** Calls matched to the endpoint they reach — only where the match was unique. */
  links: Link[];
  /** Calls that reached nothing, with the reason. A hole stated is not a hole hidden. */
  unlinked: Array<{ call: Outbound; why: string }>;
  /** Kafka topics produced to and consumed from. */
  topics: Topic[];
  /** Warehouse tables written into. */
  sinks: Sink[];
  /** Databases read directly by a batch job — the non-stream half of the pipeline. */
  sources: Source[];
}
