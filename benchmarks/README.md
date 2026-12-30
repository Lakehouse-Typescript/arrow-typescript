# Benchmarks

The [60 weighted workflows](WORKFLOWS.md) describe the broader performance
priorities. The local suites cover a subset of these workloads. Reference packages live
outside this project. The default build and tests use Node.js alone.

## Run locally

Set `ARROW_JS` to the Apache Arrow JS ESM entry point and `ICEBERG_ROOT` to
a built iceberg-typescript checkout with its Parquet and Arrow dependencies
available. The Iceberg suite creates a temporary local table and cleans it up.

```sh
export ARROW_JS=/path/to/node_modules/apache-arrow/Arrow.node.mjs
export ICEBERG_ROOT=/path/to/iceberg-typescript
export RUNS=21
npm run bench:iceberg
npm run bench:columns
```

For a three-way comparison, build a separate copy of the original implementation
and set `ARROW_BASELINE` before running the suites.

```sh
base=$(mktemp -d)
git archive 3ad5bf2 | tar -x -C "$base"
(cd "$base" && npm run build)
export ARROW_BASELINE="$base/dist/index.js"
```

Each benchmark rotates the execution order, warms up for four rounds and
reports median and p95 milliseconds per operation as JSON lines. The default
is 11 measured rounds. Short operations repeat within a round. Each sample
checks a result against the other implementations. Full input comparisons
and verification of serialized data run outside the timer.

## LZ4 streams and short strings

Run the LZ4 suite with Node.js alone. To compare with the last build before
the literal copy and UTF-8 changes, use the following commands from the project root.

```sh
base=$(mktemp -d)
git archive 88e90ce | tar -x -C "$base"
(cd "$base" && npm run build)
export ARROW_BASELINE="$base/dist/index.js"
RUNS=21 npm run bench:lz4
```

Each case uses a single batch of 100,000 rows. The inputs cover nullable
labels, a mixed table, sequential Int64 timestamps, a constant Int32 and
pseudo-random Uint32 values. Random data exercises the uncompressed fallback.
The suite checks every decoded value and requires identical stream bytes
between builds. Reads time opening the stream and decoding its buffers.
Writes start with a built table. Neither timer includes JS row conversion.

For short string builds and full scans, use the same baseline with
`RUNS=21 npm run bench:columns` and set `ARROW_JS` as described above.

## Full scans with specialized vector readers

Run the two suites above with `git archive 391f3b8` in the baseline setup
to compare against the previous reader. These medians come from 21 rounds
on a shared Linux machine using Node.js 24.16.0, Apache Arrow JS 21.2.0 and
iceberg-typescript `01cb1f5c`. The speedup divides the previous reader's
time by the new reader's time. Treat small differences as ties.

The first two rows include opening an Iceberg IPC stream and reading every
value in ten batches of 10,000 rows. The fields are an Int32 ID, a nullable
city chosen from four labels, a nullable Float64 amount and a Boolean flag.
Parquet scanning and stream generation finish before the timer starts.

The Int32 scan reads one million values across ten batches. Other scalar
scans read 100,000 values each. The numeric and Boolean cases reuse an open
vector. The three text cases open a fresh plain UTF-8 IPC stream on every
round. They contain 20 distinct ASCII labels, unique identifiers or 100
distinct multilingual labels, with a null every 17 rows.

| Workflow | Current ms | Previous ms | Apache JS ms | Speedup |
| --- | ---: | ---: | ---: | ---: |
| dictionary/full | 3.941 | 5.635 | 17.082 | 1.43× |
| utf8/full | 5.285 | 12.404 | 28.269 | 2.35× |
| int32/scan | 5.582 | 8.818 | 18.273 | 1.58× |
| utf8/scan-repeated | 2.892 | 5.239 | 14.046 | 1.81× |
| utf8/scan-unique | 10.793 | 10.639 | 13.795 | 0.99× |
| utf8/scan-unicode | 5.694 | 17.475 | 18.979 | 3.07× |
| int32/scan-dense | 0.690 | 0.962 | 2.432 | 1.39× |
| int32/scan-null-every-17 | 1.017 | 1.231 | 3.898 | 1.21× |
| int32/scan-null-every-2 | 0.970 | 1.071 | 3.751 | 1.10× |
| bool/scan-dense | 1.619 | 1.974 | 2.899 | 1.22× |
| bool/scan-null-every-17 | 1.650 | 1.937 | 4.518 | 1.17× |
| bool/scan-null-every-2 | 1.594 | 1.873 | 4.450 | 1.18× |

The largest gains came from reusing repeated strings. Unique identifiers
performed about the same in both builds. The [workflow list](WORKFLOWS.md)
tracks nullable numeric and packed Boolean scans as workflows 5 and 38.

## Reading file ranges

Run `RUNS=21 npm run bench:ranges` with Node.js alone. Both methods read the
last of eight 16,384-row batches and project the first and last of 24 columns.
The other 22 columns contain nullable UTF-8 labels. The benchmark writes plain,
LZ4 and Zstandard files to a temporary directory.

`fullFile` reads the entire file before calling `openIPCFile`. `ranges` uses
`openIPCFileAsync` with positional reads from the same open file handle.
Both timers include opening the IPC reader and decoding the selected batch.
The benchmark compares every selected value before timing and reports bytes
requested, logical read calls, median and p95. Local timings include filesystem
caching. Remote storage latency and per-request charges can change the tradeoff.

## Reading stored streams

Run `RUNS=21 npm run bench:ranges -- --stream` to scan all eight batches of
the same wide table in IPC stream format. `fullStream` transfers the entire
object in one request and projects two columns during decoding. `ranges`
uses `openIPCRangeStream` to read just the headers and those two columns.
`counts` reads only headers and checks every batch's row count. Compare
request counts and bytes alongside timings for each compression codec.

## Parallel range reads

Run `RUNS=21 npm run bench:range-concurrency` to compare one and four
concurrent reads. Set `ARROW_BASELINE` to the built `dist/index.js` from
`a1ca5f2` to use the original serial range reader for the first case.

Each sample reads 12 alternating Int32 columns from a 65,536-row batch in
an already open file. The in-memory source simulates 5 ms of latency per
request. Both paths must request the same 13 ranges and produce identical
values. The timer includes the batch header, payload reads and decoding.
The benchmark reports median and p95 latency for plain, LZ4 and Zstd files.
Actual storage latency, bandwidth and available connections affect the gain.

## Reading two of 24 columns

Run `RUNS=21 npm run bench:projection` with Node.js alone to compare
`tableFromIPC(bytes).select(columns)` and `tableFromIPC(bytes, { columns })`
in the current checkout. To reproduce the comparison with the previous reader,
use a separate build for the full read.

```sh
base=$(mktemp -d)
git archive e237f84 | tar -x -C "$base"
(cd "$base" && npm run build)
ARROW_BASELINE="$base/dist/index.js" RUNS=21 npm run bench:projection
```

Four batches contain 65,536 rows in total. Each batch has an Int32 ID,
22 nullable UTF-8 columns and a Float64 amount. Both paths return amount
and ID in that order. The benchmark builds the stream in memory and checks
every selected value before timing reads. Each timed read samples both fields
in every batch. The table shows medians from 21 rounds on a shared Linux
machine with Node.js 24.16.0.

| Stream | Full read then select (ms) | Projected read (ms) | Speedup |
| --- | ---: | ---: | ---: |
| Plain | 8.508 | 0.886 | 9.6× |
| LZ4 | 186.286 | 11.316 | 16.5× |
| Zstd | 51.338 | 2.304 | 22.3× |

These ratios describe this wide input. The savings depend on the physical
types, compression and fraction of the batch selected. File I/O, network
transfer and Parquet scanning are separate costs.

## Earlier Iceberg and column results

Node.js 24.16.0 on Linux, Intel Core i9-12900HK, Apache Arrow JS 21.2.0,
iceberg-typescript `accff92b`, arrow-typescript `3ab315b`, baseline `3ad5bf2`.
These are medians in milliseconds from 21 measured rounds on a shared machine.
Times vary with memory pressure, system load, runtime and input distribution.
The ratio divides the Apache Arrow JS time by the arrow-typescript time.
Treat small differences as ties.

### Iceberg IPC, 100,000 rows

A local Parquet table supplies ten 10,000-row batches through `scanArrowIPC`.
The four fields are an Int32 ID, nullable city with four possible strings,
nullable Float64 amount and Boolean flag. Each reader receives identical bytes.
The timer starts after Parquet scanning and IPC generation. Sampling reads the
last city of each batch. Full consumption reads every value and computes a
checksum. Round trips read and write the stream, with Apache Arrow JS checking
each output column against the source rows.

| Workflow | Current ms | Baseline ms | Apache JS ms | Ratio |
| --- | ---: | ---: | ---: | ---: |
| dictionary/open-sample | 0.525 | 85.804 | 0.757 | 1.44× |
| dictionary/full | 5.584 | 101.773 | 18.611 | 3.33× |
| dictionary/round-trip | 1.319 | 94.748 | 1.501 | 1.14× |
| utf8/open-sample | 0.253 | 0.625 | 0.243 | 0.96× |
| utf8/full | 12.794 | 19.965 | 31.964 | 2.50× |
| utf8/round-trip | 0.627 | 0.910 | 0.740 | 1.18× |

The dictionary input was 1,643,736 bytes. The new writer produced
1,641,760 bytes, the plain-output baseline produced 2,159,368 bytes and Apache
Arrow JS produced 1,643,736 bytes. The plain input was 2,159,256 bytes.

### Columns and files

Numeric cases use ten distinct batches of 100,000 Int32 values. The lookup
uses a previously accessed table. The contiguous copy allocates fresh storage.
The indexed read opens a file and reads its last batch. The baseline uses
its full file reader. String builds use 100,000 nullable values with explicit
plain UTF-8 on both sides. The equality filter returns row positions from an
already opened column using dictionary codes here and a scalar loop in both
references. It measures those particular algorithms.

| Workflow | Current ms | Baseline ms | Apache JS ms | Ratio |
| --- | ---: | ---: | ---: | ---: |
| int32/open-and-sample | 0.033 | 0.026 | 0.093 | 2.82× |
| int32/lookup-existing-table | 0.000577 | 0.582 | 0.002985 | 5.18× |
| int32/contiguous-copy | 0.442 | 0.424 | 0.445 | 1.01× |
| int32/scan | 8.841 | 11.469 | 21.209 | 2.40× |
| int32/write-stream | 0.637 | 0.541 | 0.785 | 1.23× |
| int32/write-file | 0.553 | 0.540 | 0.687 | 1.24× |
| utf8/build-repeated | 2.951 | 78.616 | 91.562 | 31.03× |
| utf8/build-unique | 5.114 | 94.934 | 85.251 | 16.67× |
| utf8/build-unicode | 9.890 | 72.927 | 91.301 | 9.23× |
| dictionary/equality-filter | 0.476 | 13.589 | 5.631 | 11.84× |
| int32/open-file-last-batch | 0.008882 | 0.031 | 0.020 | 2.24× |

## IPC buffer compaction

Run `npm run bench:compact` with Node.js alone. Set `ARROW_BASELINE` to a
second build as described above to compare against an earlier revision.
The suite checks round trips before timing IPC writes for a dense union,
its 100,000-row middle slice and a 100,000-row UTF-8 prefix. It also reports
the wire size of one Int32 backed by a million-element array.
