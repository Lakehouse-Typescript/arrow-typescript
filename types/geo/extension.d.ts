import { type Field } from '../index.js';
import { type Dimensions, type NativeShape } from './model.js';
export declare const extensionName = "ARROW:extension:name";
export declare const extensionMetadata = "ARROW:extension:metadata";
export type Encoding = 'wkb' | Lowercase<NativeShape>;
export type Layout = 'separated' | 'interleaved';
export interface GeoMetadata {
    readonly crs?: string | Readonly<Record<string, unknown>>;
    readonly crs_type?: 'projjson' | 'wkt2:2019' | 'authority_code' | 'srid';
    readonly edges?: 'spherical' | 'vincenty' | 'thomas' | 'andoyer' | 'karney';
    readonly [key: string]: unknown;
}
export interface GeometryOptions {
    readonly encoding?: Encoding;
    readonly dimensions?: Dimensions;
    readonly layout?: Layout;
    readonly nullable?: boolean;
    readonly metadata?: GeoMetadata;
}
export type GeometryInfo = {
    column: string;
    nullable: boolean;
    metadata: GeoMetadata;
} & ({
    encoding: 'wkb';
} | {
    encoding: Exclude<Encoding, 'wkb'>;
    shape: NativeShape;
    dimensions: Dimensions;
    axes: readonly string[];
    layout: Layout;
});
export declare function geometryField(name?: string, options?: GeometryOptions): Field;
/** Read geometry semantics from the field itself, including a third measure axis. */
export declare function inspectGeometryField(f: Field): GeometryInfo;
