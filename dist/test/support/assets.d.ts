import type { MapAssets } from "../../src/maps.js";
export interface AssetsDouble extends MapAssets {
    readonly fetched: string[];
    connect(): Socket;
}
export declare function assetsDouble(): AssetsDouble;
