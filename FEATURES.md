# Arrow TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [Guide](GUIDE.md)

- **[Build typed columns](GUIDE.md#build-and-access-columns)** Create vectors and combine them into record batches.
- **[Exchange geometry columns](GUIDE.md#exchange-geometry-columns)** Carry native GeoArrow coordinates, ISO WKB and coordinate metadata in Arrow IPC.
- **[Read selected columns](GUIDE.md#read-selected-columns)** Read the columns your query needs while keeping the full schema in the file.
- **[Read a byte range](GUIDE.md#read-an-ipc-file-by-byte-range)** Fetch part of an IPC file from storage.
- **[Scan a stored stream](GUIDE.md#read-a-stored-ipc-stream-by-byte-range)** Count rows or fetch selected column buffers.
- **[Stream record batches](GUIDE.md#stream-record-batches)** Consume Arrow data one batch at a time.
- **[Read Iceberg scans](GUIDE.md#read-iceberg-scans)** Use Iceberg scan results as columnar input.
- **[Use Zstandard in a browser or Worker](GUIDE.md#use-zstandard-in-a-browser-or-worker)** Supply a codec per reader or writer.
