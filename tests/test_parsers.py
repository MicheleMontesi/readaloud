import io
import unittest

import docx
import pymupdf as fitz
from ebooklib import epub

from app import parsers


class TestParsers(unittest.TestCase):
    def _sample_pdf(self, pages: int = 4) -> bytes:
        pdf = fitz.open()
        for i in range(1, pages + 1):
            page = pdf.new_page(width=595, height=842)
            page.insert_text((72, 40), "Manuale di Storia Contemporanea", fontsize=10)
            body = (
                f"Capitolo {i}. Questo è un para-\ngrafo di prova con una nota [12] e un indirizzo "
                f"https://esempio.organizzazione.it/documenti/archivio/2026/allegato-molto-lungo-test.html "
                f"alla pagina {i}."
            )
            page.insert_text((72, 200), body, fontsize=12)
            page.insert_text((290, 810), f"{i}", fontsize=10)
        data = pdf.tobytes()
        pdf.close()
        return data

    def test_pdf_cleanup_and_page_range(self) -> None:
        data = self._sample_pdf(4)
        self.assertEqual(parsers.pdf_page_count(data), 4)

        parsed = parsers.parse_file("storia.pdf", data, clean=True, replace_urls=True)
        joined = "\n".join(p["text"] for p in parsed["paragraphs"])
        self.assertNotIn("Manuale di Storia", joined)
        self.assertIn("paragrafo", joined)
        self.assertNotIn("[12]", joined)
        self.assertIn("link", joined)
        self.assertNotIn("https://", joined)

        subset = parsers.parse_file("storia.pdf", data, clean=True, replace_urls=True, page_from=2, page_to=3)
        self.assertEqual({p["page"] for p in subset["paragraphs"]}, {2, 3})

    def test_scanned_pdf_raises_friendly_error(self) -> None:
        pdf = fitz.open()
        pdf.new_page()
        data = pdf.tobytes()
        pdf.close()

        with self.assertRaises(parsers.ParseError) as ctx:
            parsers.parse_file("scansione.pdf", data)
        self.assertIn("scansionate", str(ctx.exception))

    def test_sentence_boundary_chunking(self) -> None:
        long_text = " ".join(
            f"Questa è la frase numero {i} del documento lungo di prova." for i in range(40)
        )
        chunks = parsers.split_long(long_text)
        self.assertGreaterEqual(len(chunks), 2)
        for chunk in chunks:
            self.assertLessEqual(len(chunk), parsers.MAX_CHARS)
            self.assertTrue(chunk.endswith("."))

    def test_docx_paragraphs_and_tables(self) -> None:
        doc = docx.Document()
        doc.add_heading("Introduzione", level=1)
        doc.add_paragraph("Prima riga del documento Word di esempio.")
        table = doc.add_table(rows=1, cols=2)
        table.cell(0, 0).text = "Anno"
        table.cell(0, 1).text = "2026"
        buf = io.BytesIO()
        doc.save(buf)

        parsed = parsers.parse_file("appunti.docx", buf.getvalue())
        self.assertTrue(any(p["heading"] and "Introduzione" in p["text"] for p in parsed["paragraphs"]))
        self.assertTrue(any("Anno · 2026" in p["text"] for p in parsed["paragraphs"]))

    def test_epub_extracts_title_and_strips_superscripts(self) -> None:
        book = epub.EpubBook()
        book.set_identifier("unit-test-1")
        book.set_title("Libro di Prova")
        book.set_language("it")
        chapter = epub.EpubHtml(title="Cap 1", file_name="c1.xhtml", lang="it")
        chapter.content = "<html><body><h1>Capitolo Uno</h1><p>Testo del libro<sup>1</sup> con calma.</p></body></html>"
        book.add_item(chapter)
        book.add_item(epub.EpubNcx())
        book.add_item(epub.EpubNav())
        book.spine = [chapter]

        buf = io.BytesIO()
        epub.write_epub(buf, book)
        parsed = parsers.parse_file("libro.epub", buf.getvalue(), clean=True)
        self.assertEqual(parsed["title"], "Libro di Prova")
        self.assertTrue(any("Testo del libro con calma." in p["text"] for p in parsed["paragraphs"]))

    def test_markdown_strips_formatting(self) -> None:
        raw = b"# Titolo\n\nTesto con **grassetto** e [un collegamento](https://example.com)."
        parsed = parsers.parse_file("note.md", raw)
        self.assertTrue(any(p["heading"] and p["text"] == "Titolo" for p in parsed["paragraphs"]))
        self.assertTrue(any("Testo con grassetto e un collegamento." in p["text"] for p in parsed["paragraphs"]))


if __name__ == "__main__":
    unittest.main()
