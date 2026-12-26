# Copyright (C) 2025 International Telecommunication Union (ITU)
# SPDX-License-Identifier: Apache-2.0


import asyncio
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import cv2
import numpy as np

# pypdf (BSD-3-Clause), not PyMuPDF (dual AGPL-3.0 / Artifex commercial):
# the dataprep image is redistributed, and an Apache-2.0 project linking an
# AGPL library into it would contradict the licence it declares (issue #2241).
import pypdf
from comps import CustomLogger

# Might need to check the path
from comps.dataprep.src.utils import document_loader as origin_document_loader

from tracing import setup_json_logging, setup_trace_logging

logger = CustomLogger("genie-ai_prepare_doc_util")

# Wire the logger into the JSON envelope like every other service logger
# (the OPEA bracket format is not recognised by the collector's plain-text
# severity path, so an unwired logger reaches VictoriaLogs as Unspecified).
setup_trace_logging("genie-ai_prepare_doc_util")
setup_json_logging("genie-ai_prepare_doc_util")
# The vendored comps utils module (imported just above for the standard
# loader) logs through its own CustomLogger("prepare_doc_util") — its
# conversion progress and fetch-failure records after the build patch that
# routed its prints there (issue #1662). Unwired, those records would reach
# VictoriaLogs in the bracket format with severity Unspecified.
setup_trace_logging("prepare_doc_util")
setup_json_logging("prepare_doc_util")

# Remote docling-serve endpoint (when set, document processing is delegated to remote GPU node)
DOCLING_ENDPOINT = os.getenv("DOCLING_ENDPOINT", "")
DOCLING_ENDPOINT_TIMEOUT = int(os.getenv("DOCLING_ENDPOINT_TIMEOUT", 120))


def _resolve_docling_device(env_device, cuda_available=None):
    """Map the DOCLING_DEVICE env value to a docling AcceleratorDevice.

    Default is CUDA — GPU OCR is the production configuration. When CUDA is
    requested but no GPU is available (a non-GPU local run, a CPU-only
    deployment), fall back to CPU with a visible warning instead of crashing
    at docling init.
    """
    if env_device == "cpu":
        return AcceleratorDevice.CPU
    if cuda_available is None:
        try:
            import torch

            cuda_available = torch.cuda.is_available()
        except ImportError:
            cuda_available = False
    if cuda_available:
        return AcceleratorDevice.CUDA
    logger.warning(f"DOCLING_DEVICE={env_device} requested but no CUDA GPU available — falling back to CPU.")
    return AcceleratorDevice.CPU


# The LOCAL docling converter is built ONLY when no remote docling-serve is
# configured (DOCLING_ENDPOINT empty). With a remote endpoint set, the
# conversion is delegated (see _load_with_docling_remote) and the local
# pipeline is never used — so the image does not need docling, easyocr or
# torch at all. That is the slim image (issue #2000): it carries no local
# model and delegates every model call, the document conversion included.
#
# The consequence is deliberate: a slim image WITHOUT DOCLING_ENDPOINT has no
# local converter, and the error below names the remedy instead of failing
# with an ImportError traceback.
docling_converter = None
# The easyocr reader the PDF image-OCR branch uses. None until the local
# pipeline below builds it; the OCR branch raises a configuration error
# naming DOCLING_ENDPOINT instead of NameError-ing on a missing global
# when the slim image (remote docling) reaches a PDF with embedded images.
reader = None

if not DOCLING_ENDPOINT:
    try:
        # The easyocr and docling imports sit INSIDE the try so that a missing
        # dependency is caught here — above the try they would raise before the
        # handler exists, and the remedy below would never be logged.
        import easyocr
        from docling.datamodel.base_models import InputFormat
        from docling.datamodel.pipeline_options import (
            AcceleratorDevice,
            AcceleratorOptions,
            EasyOcrOptions,
            PdfPipelineOptions,
        )
        from docling.document_converter import (
            DocumentConverter,
            PdfFormatOption,
        )

        reader = easyocr.Reader(["en"])  # Can add more languages later

        # configuring Docling to use easyocr (more lightweight than OPEA default library)
        ocr_options = EasyOcrOptions(lang=["en"])

        # FIX: Configurable Accelerator Device (Default: CUDA)
        # Reads 'DOCLING_DEVICE' env var: 'cpu' forces CPU, otherwise defaults to CUDA.
        # CUDA is only selected when a GPU is actually available (see
        # _resolve_docling_device); otherwise the code falls back to CPU.
        env_device = os.getenv("DOCLING_DEVICE", "cuda").lower()
        device_selection = _resolve_docling_device(env_device)
        logger.info(
            f"Docling configured to use {'CUDA (GPU)' if device_selection == AcceleratorDevice.CUDA else 'CPU'}."
        )

        accelerator_options = AcceleratorOptions(num_threads=4, device=device_selection)

        # Pipeline for PDFs and Images (for layout analysis and OCR)
        pdf_and_image_pipeline_config = PdfPipelineOptions(
            do_ocr=True, ocr_options=ocr_options, accelerator_options=accelerator_options
        )

        # Map PDF file type to relevant pipeline
        format_options = {
            InputFormat.PDF: PdfFormatOption(pipeline_options=pdf_and_image_pipeline_config),
            # Later can add pipelines for other file formats
        }

        # 5. Initialize the converter once, passing the format_options dict
        docling_converter = DocumentConverter(format_options=format_options)

    except ImportError:
        logger.error(
            "Please install docling and its dependencies: pip install docling easyocr — "
            "or point DOCLING_ENDPOINT at a docling-serve endpoint, which is what the slim "
            "image (issue #2000) expects: it carries no local converter."
        )
        raise
else:
    logger.info(
        f"Docling conversion delegated to the remote endpoint {DOCLING_ENDPOINT} — no local converter is built."
    )


### Docling document loader ############################################################
# Serves as a more heavy and robust tool for extracting content from more complex PDF files


async def _load_with_docling_remote(doc_path: str) -> str:
    """
    Asynchronously sends a document to a remote docling-serve endpoint
    and returns the extracted Markdown content.

    Requires DOCLING_ENDPOINT env var to be set (e.g. https://gpu-host/docling).
    Uses the docling-serve v1 API: POST /v1/convert/file.
    """
    import aiohttp

    logger.info(f"Processing document via remote docling-serve: {doc_path}")

    # Read file bytes before entering async context to avoid handle leak
    with open(doc_path, "rb") as f:
        file_bytes = f.read()

    # OPEA_SSL_SKIP_VERIFY is the transitional chart spelling until #3144.
    _skip_ssl = (os.getenv("MODEL_SSL_SKIP_VERIFY") or os.getenv("OPEA_SSL_SKIP_VERIFY", "")) == "1"
    connector = aiohttp.TCPConnector(ssl=not _skip_ssl)
    timeout = aiohttp.ClientTimeout(total=DOCLING_ENDPOINT_TIMEOUT)
    headers = {}
    api_key = os.getenv("VLLM_API_KEY", "")
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    async with aiohttp.ClientSession(timeout=timeout, connector=connector, headers=headers) as session:
        data = aiohttp.FormData()
        data.add_field("files", file_bytes, filename=Path(doc_path).name)

        async with session.post(
            f"{DOCLING_ENDPOINT}/v1/convert/file",
            data=data,
        ) as resp:
            resp.raise_for_status()
            result = await resp.json()
            # Docling v1+ returns JSON: {"document": {"md_content": "...", ...}, "status": "..."}
            doc = result.get("document", {})
            md_content = doc.get("md_content")
            if md_content:
                return md_content
            # Fallback: try html_content or text_content
            return doc.get("html_content") or doc.get("text_content") or ""


async def load_with_docling(doc_path: str) -> str:
    """
    Asynchronously processes any Docling-supported file (PDF, DOCX, PPTX,
    HTML, images, etc.) and returns its content as RAG-ready Markdown.

    When DOCLING_ENDPOINT is set, delegates to a remote docling-serve instance.
    Otherwise, uses the in-process converter.
    """
    if DOCLING_ENDPOINT:
        return await _load_with_docling_remote(doc_path)

    def process_doc():
        # .convert() handles parsing, layout analysis, table extraction, and OCR
        result = docling_converter.convert(doc_path)
        # Exporting to Markdown for enhanced readability.
        return result.document.export_to_markdown()

    loop = asyncio.get_running_loop()
    content = await loop.run_in_executor(None, process_doc)
    return content


# The single owner of the docling-supported extension set. The ingest caller
# (`genieai_dataprep_arangodb.py`) imports this constant to decide which files
# are routed here; a second, restated tuple would let the two lists drift
# apart and silently flip this guard between live and dead (issue #1661).
#
# `.txt` is deliberately absent (issue #1985): docling has no plain-text
# format, so a .txt routed here failed with `File format not allowed` after a
# successful upload — a file the repository accepts but no deployment with the
# shipped CONTENT_EXTRACTION_METHOD=docling default could ever ingest. The
# standard loader reads plain text, so the caller routes .txt there instead.
DOCLING_SUPPORTED_EXTENSIONS = (".pdf", ".docx", ".pptx", ".xlsx", ".html", ".md", ".asciidoc")


async def docling_document_loader(doc_path):
    if doc_path.endswith(DOCLING_SUPPORTED_EXTENSIONS):
        return await load_with_docling(doc_path)
    else:
        logger.warning(f"File type {doc_path} not supported by Docling")


def genieai_process_page(doc, idx):
    page = doc.pages[idx]
    pagetext = (page.extract_text() or "").strip()
    result = pagetext if pagetext.endswith(("!", "?", ".")) else pagetext + "."

    page_images = page.images
    if page_images:
        if reader is None:
            raise RuntimeError(
                "PDF page images need OCR but the easyocr reader was never built — the local "
                "docling pipeline is not initialised (DOCLING_ENDPOINT is set), so image-only "
                "content cannot be extracted from this PDF."
            )
        for _img_index, img in enumerate(page_images):
            try:
                # pypdf hands back the raw stream bytes (unlike PyMuPDF, which
                # re-encoded every image to PNG): CCITT/JBIG2/JPX scans may not
                # be decodable by cv2, and one malformed image must skip with a
                # warning rather than fail the page future and the whole ingest.
                img_bytes = img.data
                img_array = cv2.imdecode(np.frombuffer(img_bytes, np.uint8), cv2.IMREAD_COLOR)
                if img_array is None:
                    logger.warning(f"Skipping undecodable embedded image on page {idx} — cv2.imdecode returned None.")
                    continue
                # img_result = pytesseract.image_to_string(img_array, lang="eng", config="--psm 6")
                img_result = "".join(reader.readtext(img_array, detail=0))
            except Exception as exc:
                logger.warning(f"Skipping unreadable embedded image on page {idx}: {exc}")
                continue

            # add results
            pageimg = img_result.strip()
            pageimg += "" if pageimg.endswith(("!", "?", ".")) else "."
            result += pageimg

    return result


def genieai_load_pdf(pdf_path):
    doc = pypdf.PdfReader(pdf_path)
    results = {}

    with ThreadPoolExecutor(max_workers=4) as executor:
        futures = {executor.submit(genieai_process_page, doc, i): i for i in range(len(doc.pages))}
        for future in as_completed(futures):
            page_idx = futures[future]
            results[page_idx] = future.result()

    combined_result = "".join(results[i] for i in sorted(results))
    return combined_result


async def document_loader(doc_path):
    if doc_path.endswith(".pdf"):
        # return await load_pdf_async(doc_path) # to be tested later
        return genieai_load_pdf(doc_path)
    else:
        return await origin_document_loader(doc_path)


def is_valid_content(chunk):
    """Check if chunk content is suitable for LLM, rather than web archive content or base64 encoded content."""
    if not chunk:
        return False

    # Check if content is predominantly base64/web archive
    lines = chunk.split("\n")

    # Count problematic lines
    problematic_lines = 0
    for line in lines:
        line = line.strip()
        if (
            line.startswith("//")
            or "base64" in line.lower()
            or "MIME-Version" in line
            or "Content-Type:" in line
            or "Content-Transfer-Encoding" in line
            or line.startswith("------=_NextPart_")
            or
            # Base64 pattern: long strings of alphanumeric chars with + and /
            (len(line) > 50 and line.replace("+", "").replace("/", "").replace("=", "").isalnum())
        ):
            problematic_lines += 1

    # If more than 50% of lines are problematic, consider it invalid
    if len(lines) > 0 and problematic_lines / len(lines) > 0.5:
        return False

    # Also check for readable text content
    readable_chars = sum(1 for char in chunk if char.isalnum() or char.isspace())
    return not (len(chunk) > 0 and readable_chars / len(chunk) < 0.7)
