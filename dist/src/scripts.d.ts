/**
 * Input-script detection for detect(): the walk only transliterates
 * systems whose source script matches the input — loading every bundled
 * map per request exceeds the Workers CPU budget (1102s in production).
 * Ranges cover exactly the source scripts present in the corpus.
 */
type ScriptName = string;
export declare const SCRIPT_RANGES: ReadonlyArray<readonly [ScriptName, ReadonlyArray<readonly [number, number]>]>;
export declare function detectInputScript(input: string): ScriptName | null;
export declare const FAMILIES: Readonly<Record<ScriptName, readonly string[]>>;
export declare function sourceMatchesScript(sourceScript: string | undefined, detected: string): boolean;
export {};
