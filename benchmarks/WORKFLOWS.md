# Arrow performance priorities

These 60 workloads share a 100% performance budget for an Iceberg-heavy Node.js
application. Weights are planning estimates based on expected frequency, work per
row and memory pressure. They describe what to optimize first. Production traces
would let us refine them. Every workflow has the same correctness requirements.
Interoperability, input validation and resource limits are release checks at every
weight.

The [benchmark guide](README.md) separates measured results from this broader
workload inventory. Each row describes a task and a way to evaluate it.

| Rank | Weight | Workflow | Primary measurement |
| ---: | ---: | --- | --- |
| 1 | 5.8% | Read every value from Iceberg dictionary IPC | Full scan time and rows/s |
| 2 | 5.1% | Read every value from Iceberg plain UTF-8 IPC | Full scan time and rows/s |
| 3 | 4.5% | Read and rewrite Iceberg dictionary IPC | Round-trip time and output bytes |
| 4 | 4.2% | Open Iceberg dictionary IPC and sample each batch | Time to usable columns |
| 5 | 3.8% | Scan nullable numeric columns by batch | Rows/s at several null densities |
| 6 | 3.4% | Build UTF-8 columns from repeated strings | Build time and peak memory |
| 7 | 3.1% | Read and rewrite Iceberg plain UTF-8 IPC | Round-trip time and output bytes |
| 8 | 2.9% | Filter dictionary strings by equality | Time to matching row positions |
| 9 | 2.7% | Look up a column repeatedly across batches | Lookup latency and bytes copied |
| 10 | 2.6% | Stream Iceberg results to the first usable batch | Time to first batch |
| 11 | 2.5% | Build UTF-8 columns from unique identifiers | Build time and allocation rate |
| 12 | 2.4% | Adopt packed UTF-8 offsets, bytes and validity bits | Validation time and bytes copied |
| 13 | 2.3% | Write a numeric IPC stream | GB/s and wire bytes |
| 14 | 2.2% | Open Iceberg plain UTF-8 IPC and sample each batch | Time to usable columns |
| 15 | 2.1% | Scan a million dense Int32 values | Rows/s and checksum |
| 16 | 2.0% | Project a few columns from a wide table | Elapsed time and retained bytes |
| 17 | 2.0% | Open numeric IPC and sample a value | Time to first value |
| 18 | 1.9% | Write a numeric IPC file | GB/s and footer overhead |
| 19 | 1.9% | Build multilingual UTF-8 columns | Build time and bytes allocated |
| 20 | 1.8% | Construct a dictionary from repeated strings | Build time by cardinality |
| 21 | 1.8% | Slice a nullable batch at arbitrary bit offsets | Latency and bitmap work |
| 22 | 1.7% | Convert native typed arrays to record batches | Rows/s and buffer sharing |
| 23 | 1.7% | Read fragmented IPC streams incrementally | Throughput by chunk size |
| 24 | 1.6% | Apply successive dictionary updates across batches | Time and retained bytes per delta |
| 25 | 1.6% | Read one indexed batch near the end of a file | Open plus random read latency |
| 26 | 1.5% | Process a long stream with a slow consumer | Peak live bytes and queued chunks |
| 27 | 1.5% | Read Zstandard-compressed IPC | Decoded MB/s and peak memory |
| 28 | 1.4% | Read LZ4-compressed IPC | Decoded MB/s and peak memory |
| 29 | 1.4% | Combine batch fragments into one contiguous column | Copy time and allocation size |
| 30 | 1.4% | Read random rows across uneven batch boundaries | Median and p95 lookup latency |
| 31 | 1.3% | Write Zstandard-compressed IPC | MB/s and compression ratio |
| 32 | 1.3% | Write LZ4-compressed IPC | MB/s and compression ratio |
| 33 | 1.3% | Build a batch from JavaScript row objects | Rows/s and heap growth |
| 34 | 1.2% | Materialize plain JavaScript rows from columns | Rows/s and heap growth |
| 35 | 1.2% | Project and serialize a sliced batch | Wall time and payload size |
| 36 | 1.2% | Filter numeric rows by a range | Time to matching row positions |
| 37 | 1.1% | Count nulls across sparse and dense validity bitmaps | Bitmap throughput |
| 38 | 1.1% | Scan packed Boolean columns | Values/s and null correctness |
| 39 | 1.1% | Decode binary payloads as views | Access latency and copied bytes |
| 40 | 1.0% | Scan Int64 and UInt64 identifiers | BigInt values/s |
| 41 | 1.0% | Scan timestamps across time units and zones | Values/s and precision |
| 42 | 1.0% | Read and write decimal values | Values/s by precision and scale |
| 43 | 0.9% | Read nested lists and structs | Leaf values/s and peak memory |
| 44 | 0.9% | Build nested lists and structs | Build time by depth and fan-out |
| 45 | 0.9% | Round-trip ordered maps and duplicate keys | Pairs/s and key order |
| 46 | 0.8% | Append many small record batches to a table | Total time and metadata growth |
| 47 | 0.8% | Read a very wide schema with field metadata | Header latency and bytes |
| 48 | 0.8% | Process empty batches and schema-only streams | Setup latency and schema fidelity |
| 49 | 0.7% | Read all-null columns with missing dictionaries | Allocation rate and null count |
| 50 | 0.7% | Read a file with many dictionary columns | Open latency and dictionary memory |
| 51 | 0.7% | Process high-cardinality dictionary input | Heap growth and lookup time |
| 52 | 0.6% | Read unaligned byte views and sliced Node buffers | Copy overhead and correctness |
| 53 | 0.6% | Scan large-offset strings, lists and binary values | Rows/s and offset conversion cost |
| 54 | 0.6% | Read fixed-size binary identifiers | Values/s and copied bytes |
| 55 | 0.5% | Scan fixed-size list embeddings | Elements/s and allocation rate |
| 56 | 0.5% | Round-trip Float16 columns | Values/s and precision |
| 57 | 0.4% | Cancel an incremental reader or writer early | Cleanup latency and upstream pulls |
| 58 | 0.4% | Enforce metadata and decoded-body limits | Time and memory before rejection |
| 59 | 0.3% | Exchange mixed schemas with Apache Arrow JS | File and stream fidelity |
| 60 | 0.3% | Exchange mixed schemas with PyArrow | File and stream fidelity |
