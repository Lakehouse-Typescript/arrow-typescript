from decimal import Decimal
from pathlib import Path
import sys
import pyarrow as pa

root = Path(sys.argv[1])
schema = pa.schema([
    pa.field("id", pa.uint64(), nullable=False, metadata={"source": "primary"}),
    ("text", pa.string()), ("ok", pa.bool_()), ("payload", pa.binary()),
    ("tags", pa.list_(pa.int16())), ("info", pa.struct([("x", pa.float64())])),
    ("price", pa.decimal128(20, 2)), ("at", pa.timestamp("ns", "UTC")),
    ("day", pa.date32()), ("token", pa.binary(2)), ("elapsed", pa.duration("us")), ("empty", pa.null()),
    ("half", pa.float16()), ("wide", pa.large_string()), ("largeBytes", pa.large_binary()),
    ("children", pa.large_list(pa.uint8())), ("pair", pa.list_(pa.int32(), 2)),
    ("pairs", pa.map_(pa.string(), pa.int32())), ("small", pa.decimal32(9, 2)), ("medium", pa.decimal64(18, 0)),
    ("offset", pa.month_day_nano_interval()),
], metadata={"owner": "test"})
table = pa.Table.from_arrays([
    [2**64 - 1, 0, 42], ["東京🌲", None, ""], [False, None, True], [b"\xff\x00", None, b""],
    [[1, None, -2], None, []], [{"x": 1.25}, None, {"x": None}],
    [Decimal("-123456789012345678.90"), None, Decimal(0)], [1234567890123456789, None, -1],
    [-2, None, 0], [b"\x01\x02", None, b"\x00\x00"], [-100, None, 0], [None] * 3,
    [-1.25, None, 65504.0], ["🙂", None, ""], [bytes([0, 253]), None, b""],
    [[1, None, 255], None, []], [[None, 7], None, [1, 2]], [[("a", 1), ("a", None)], None, []],
    [Decimal("-1.23"), None, Decimal(0)], [Decimal("999999999999999999"), None, Decimal(-1)],
    [(2, -8, 2**63 - 1), None, (-1, 4, -(2**63))],
], schema=schema)
d1 = pa.DictionaryArray.from_arrays(pa.array([0, None, 1], pa.int8()), ["a", "b"])
d2 = pa.DictionaryArray.from_arrays(pa.array([1, 2], pa.int8()), ["a", "b", "c"])
dictionaries = pa.table({"label": pa.chunked_array([d1, d2])})
nested = pa.table({
    "details": pa.StructArray.from_arrays([d1], names=["label"]),
    "id": pa.array([10, 20, 30], pa.int32()),
})
byte_views = pa.table({
    "text": pa.array(["東京東京", "東京東京!", None, ""], pa.string_view()),
    "data": pa.concat_arrays([
        pa.array([b"\xff" * 64, None], pa.binary_view()),
        pa.array([b"\x00\xff", b"*" * 32], pa.binary_view()),
    ]),
    "items": pa.array([[], ["inline", None], None, ["a long string value"]], pa.list_(pa.string_view())),
    "id": pa.array([10, 20, 30, 40], pa.int32()),
})
encoded = pa.table({
    "views": pa.ListViewArray.from_arrays([2, 1, 0, 0], [2, 0, 3, 0], pa.array([12, None, 14, 15], pa.int32()),
                                         mask=pa.array([False, True, False, False])),
    "large": pa.array([["x"], None, [], ["z", None]], pa.large_list_view(pa.string())),
    "runs16": pa.RunEndEncodedArray.from_arrays(pa.array([2, 3, 4], pa.int16()), ["x", None, "z"]),
    "runs32": pa.RunEndEncodedArray.from_arrays(pa.array([2, 3, 4], pa.int32()),
                                              pa.array([["a", None], [], None], pa.list_view(pa.string()))),
    "runs64": pa.RunEndEncodedArray.from_arrays(pa.array([1, 3, 4], pa.int64()), [1, None, -3]),
    "id": pa.array([1, 2, 3, 4], pa.int32()),
})
for fmt in ["file", "stream"]:
    open_reader = getattr(pa.ipc, "open_" + fmt)
    open_writer = getattr(pa.ipc, "new_" + fmt)
    with open_reader(str(root / ("ts." + fmt))) as reader:
        actual = reader.read_all()
        assert actual.schema.equals(schema, check_metadata=True), actual.schema
        assert actual.equals(table), actual
        assert [batch.num_rows for batch in actual.to_batches()] == [2, 1]
    with open_reader(str(root / ("ts.dict." + fmt))) as reader:
        labels = reader.read_all().column("label")
        assert pa.types.is_dictionary(labels.type)
        assert labels.to_pylist() == ["a", None, "b", "b", "c"]
    with open_reader(str(root / ("ts.bytes." + fmt))) as reader:
        result = reader.read_all()
        result.validate(full=True)
        assert result.equals(byte_views), result
    options = pa.ipc.IpcWriteOptions(compression="zstd")
    with open_reader(str(root / ("ts.encoded." + fmt))) as reader:
        result = reader.read_all()
        result.validate(full=True)
        assert result.schema == encoded.schema, result.schema
        assert result.to_pylist() == encoded.to_pylist(), result
    with open_writer(str(root / ("py.encoded." + fmt)), encoded.schema, options=options) as writer:
        writer.write_table(encoded)
    with open_writer(str(root / ("py.bytes." + fmt)), byte_views.schema, options=options) as writer:
        writer.write_table(byte_views)
    with open_reader(str(root / ("ts.views." + fmt))) as reader:
        views = reader.read_all()
        views.validate(full=True)
        choice = views.column("choice").chunk(0)
        assert choice.type_codes.to_pylist() == [5, 9, 5, 9]
        assert choice.offsets.to_pylist() == [0, 0, 1, 1]
        assert choice.field(0).to_pylist() == [1, None]
        assert choice.field(1).to_pylist() == ["a", "b"]
        assert views.column("pairs").to_pylist() == [[("a", 2), ("a", 3)], [], [("b", 4)], [("c", 5)]]
    # Start with fresh child arrays so the reader sees gaps in a dense union.
    gapped = pa.UnionArray.from_dense(
        pa.array([5, 9, 5, 9], pa.int8()), pa.array([1, 1, 3, 2], pa.int32()),
        [pa.array([0, 1, 2, None], pa.int64()), pa.array(["skip", "a", "b", "skip"])],
        field_names=["i", "s"], type_codes=[5, 9])
    views = views.set_column(0, "choice", gapped)
    views.validate(full=True)
    # The length prefix and metadata version are independent.
    for version in (pa.ipc.MetadataVersion.V4, pa.ipc.MetadataVersion.V5):
        options = pa.ipc.IpcWriteOptions(metadata_version=version, use_legacy_format=True)
        with open_writer(str(root / (version.name.lower() + "." + fmt)), views.schema, options=options) as writer:
            writer.write_table(views)
    with open_writer(str(root / ("py." + fmt)), schema) as writer:
        writer.write_table(table, max_chunksize=2)
    with open_writer(str(root / ("nested." + fmt)), nested.schema) as writer:
        writer.write_table(nested)
    options = pa.ipc.IpcWriteOptions(emit_dictionary_deltas=True)
    with open_writer(str(root / ("dict." + fmt)), dictionaries.schema, options=options) as writer:
        writer.write_table(dictionaries)

compressed = pa.table({"repeated": pa.array([42] * 80000, pa.int32()), "tiny": pa.array([None] * 80000, pa.bool_())})
for codec in ["lz4", "zstd"]:
    for fmt in ["file", "stream"]:
        name = codec + "." + fmt
        open_reader = getattr(pa.ipc, "open_" + fmt)
        open_writer = getattr(pa.ipc, "new_" + fmt)
        with open_reader(str(root / ("ts." + name))) as reader:
            if fmt == "file":
                assert reader.metadata == {b"file": b"custom"}
                result = reader.get_batch_with_custom_metadata(0)
            else:
                result = reader.read_next_batch_with_custom_metadata()
            assert dict(result.custom_metadata) == {b"batch": b"custom"}
            assert result.batch.equals(compressed.to_batches()[0])
        options = pa.ipc.IpcWriteOptions(compression=codec)
        kwargs = {"metadata": {"file": "custom"}} if fmt == "file" else {}
        with open_writer(str(root / ("py." + name)), compressed.schema, options=options, **kwargs) as writer:
            writer.write_batch(compressed.to_batches()[0], custom_metadata={"batch": "custom"})
