import tempfile
import unittest
from pathlib import Path

from app import db, tts


class TestTtsAndDatabase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._orig_data = db.DATA_DIR
        self._orig_tts_data = tts.DATA_DIR
        self._orig_db = db.DB_PATH
        self._orig_cache = tts.CACHE_DIR
        self._orig_export = tts.EXPORT_DIR

        root = Path(self._tmp.name)
        db.DATA_DIR = root
        tts.DATA_DIR = root
        db.DB_PATH = root / "library.db"
        tts.CACHE_DIR = root / "audio"
        tts.EXPORT_DIR = root / "export"
        db.init()

    def tearDown(self) -> None:
        db.DATA_DIR = self._orig_data
        tts.DATA_DIR = self._orig_tts_data
        db.DB_PATH = self._orig_db
        tts.CACHE_DIR = self._orig_cache
        tts.EXPORT_DIR = self._orig_export
        self._tmp.cleanup()

    def test_speakable_pronunciations(self) -> None:
        out = tts.speakable("Vedi art. 5, es. qui", [["art.", "articolo"], ["es.", "esempio"]])
        self.assertEqual(out, "Vedi articolo 5, esempio qui.")

    def test_strip_id3_tags_and_merge_mp3(self) -> None:
        id3v2 = b"ID3\x03\x00\x00\x00\x00\x00\x04ABCD"
        frame_a = b"\xff\xf3\x44\xc4" + b"\x11" * 40
        frame_b = b"\xff\xf3\x44\xc4" + b"\x22" * 40
        id3v1 = b"TAG" + b"\x00" * 125

        self.assertEqual(tts.strip_tags(id3v2 + frame_a + id3v1), frame_a)

        p1 = Path(self._tmp.name) / "a.mp3"
        p2 = Path(self._tmp.name) / "b.mp3"
        merged = Path(self._tmp.name) / "merged.mp3"
        p1.write_bytes(id3v2 + frame_a + id3v1)
        p2.write_bytes(id3v2 + frame_b + id3v1)

        tts.merge_mp3([p1, p2], merged)
        self.assertEqual(merged.read_bytes(), frame_a + frame_b)

    def test_database_lifecycle_and_selective_storage_cleanup(self) -> None:
        doc1 = db.add_document("Primo", "txt", [{"text": "Uno.", "page": None, "heading": False}], [])
        doc2 = db.add_document("Secondo", "txt", [{"text": "Due.", "page": None, "heading": False}], [])

        loaded = db.get_document(doc1)
        self.assertIsNotNone(loaded)
        self.assertEqual(loaded["total"], 1)

        bm = db.add_bookmark(doc1, 0, "Punto importante")
        self.assertTrue(db.set_position(doc1, 1))
        self.assertTrue(db.delete_bookmark(bm["id"]))

        # Simulate cached audio files for both documents
        f1 = tts.cache_path("Uno.", db.DEFAULT_VOICE, "+0%", doc_id=doc1)
        f2 = tts.cache_path("Due.", db.DEFAULT_VOICE, "+0%", doc_id=doc2)
        f1.parent.mkdir(parents=True, exist_ok=True)
        f2.parent.mkdir(parents=True, exist_ok=True)
        f1.write_bytes(b"\xff\xf3" + b"\x00" * 1000)
        f2.write_bytes(b"\xff\xf3" + b"\x00" * 2000)

        summary = tts.storage_summary(db.list_documents(), limit_mb=300)
        self.assertEqual(len(summary["items"]), 2)
        self.assertGreater(summary["disk_free"], 0)

        freed = tts.clear_audio([doc1])
        self.assertEqual(freed, 1002)
        summary_after = tts.storage_summary(db.list_documents(), limit_mb=300)
        self.assertEqual([i["doc_id"] for i in summary_after["items"]], [doc2])

        self.assertTrue(db.delete_document(doc1))
        self.assertTrue(db.delete_document(doc2))


if __name__ == "__main__":
    unittest.main()
