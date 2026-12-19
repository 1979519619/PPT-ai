"""CPU OCR worker. Only the model engine is reused between framed requests."""
import base64
import contextlib
import hashlib
import json
import math
import os
from pathlib import Path
import socket
import sys

MAX_INPUT = 48 * 1024 * 1024
MAX_OUTPUT = 2 * 1024 * 1024
STAGE = "verify-resources"
MODELS = {
    "ch_PP-OCRv4_det_mobile.onnx": "d2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9",
    "ch_PP-OCRv4_rec_mobile.onnx": "48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b",
    "ch_ppocr_mobile_v2.0_cls_mobile.onnx": "e47acedf663230f8863ff1ab0e64dd2d82b838fceb5957146dab185a89d6215c",
    "ppocr_keys_v1.txt": "28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7",
}


def deny_network(*_args, **_kwargs):
    raise RuntimeError("本地识别禁止联网或自动下载资源")


def load_engine():
    global STAGE
    STAGE = "verify-resources"
    runtime = Path(sys.argv[1]).resolve()
    model_dir = runtime / "models"
    for name, expected in MODELS.items():
        candidate = model_dir / name
        if not candidate.is_file():
            raise RuntimeError("本地识别模型缺失，请重新准备资源")
        with candidate.open("rb") as source:
            actual = hashlib.file_digest(source, "sha256").hexdigest()
        if actual != expected:
            raise RuntimeError("本地识别模型校验失败，请重新准备资源")

    # Explicit local models plus a hard download/network prohibition protect
    # offline startup even if an upstream default changes in a future build.
    socket.create_connection = deny_network
    socket.socket.connect = deny_network
    socket.socket.connect_ex = deny_network
    STAGE = "load-runtime"
    from rapidocr import EngineType, ModelType, OCRVersion, RapidOCR
    from rapidocr.utils.download_file import DownloadFile
    DownloadFile.run = staticmethod(deny_network)
    import onnxruntime
    onnxruntime.disable_telemetry_events()

    params = {
        "Global.log_level": "critical",
        "Global.model_root_dir": str(model_dir),
        "Global.text_score": 0.45,
        "Global.max_side_len": 4096,
        "Global.return_word_box": False,
        "EngineConfig.onnxruntime.intra_op_num_threads": 4,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        "EngineConfig.onnxruntime.use_cuda": False,
        "EngineConfig.onnxruntime.use_dml": False,
        "EngineConfig.onnxruntime.use_cann": False,
        "EngineConfig.onnxruntime.use_coreml": False,
        "Det.model_path": str(model_dir / "ch_PP-OCRv4_det_mobile.onnx"),
        "Cls.model_path": str(model_dir / "ch_ppocr_mobile_v2.0_cls_mobile.onnx"),
        "Rec.model_path": str(model_dir / "ch_PP-OCRv4_rec_mobile.onnx"),
        "Rec.rec_keys_path": str(model_dir / "ppocr_keys_v1.txt"),
    }
    for section in ("Det", "Cls", "Rec"):
        params[f"{section}.engine_type"] = EngineType.ONNXRUNTIME
        params[f"{section}.model_type"] = ModelType.MOBILE
        params[f"{section}.ocr_version"] = OCRVersion.PPOCRV4
    STAGE = "initialize-engine"
    return RapidOCR(params=params)


def recognize(engine, regions):
    import cv2
    import numpy as np
    results = []
    for region in regions:
        identifier = str(region.get("id", ""))
        try:
            encoded = region.get("png")
            if not isinstance(encoded, str):
                raise ValueError("bad image")
            image_bytes = base64.b64decode(encoded, validate=True)
            # Decode only the in-memory selected crop. cv2's BGR ndarray is the
            # documented RapidOCR input, avoiding file/network image loaders.
            image = cv2.imdecode(np.frombuffer(image_bytes, dtype=np.uint8), cv2.IMREAD_COLOR)
            if image is None or image.size == 0 or image.shape[0] * image.shape[1] > 40 * 1024 * 1024:
                raise ValueError("bad image dimensions")
            output = engine(image)
            boxes, texts, scores = output.boxes, output.txts, output.scores
            lines = []
            if boxes is not None and texts is not None and scores is not None:
                if len(boxes) != len(texts) or len(texts) != len(scores) or len(texts) > 600:
                    raise ValueError("incomplete or excessive OCR result")
                for box, text, score in zip(boxes, texts, scores):
                    points = [[float(point[0]), float(point[1])] for point in box]
                    confidence = float(score)
                    if len(points) != 4 or not all(math.isfinite(value) for point in points for value in point) or not math.isfinite(confidence):
                        continue
                    text = str(text).strip()
                    if text:
                        lines.append({"box": points, "text": text, "confidence": confidence})
            results.append({"id": identifier, "lines": lines})
        except Exception:
            results.append({"id": identifier, "lines": [], "error": "该选区无法识别，请重新圈选或校正原文"})
    return results


def serve_one(engine, startup_failure, inbox, outbox):
    # Keep the request's bytes, decoded arrays and result in this stack frame.
    # Drop all these references before the next blocking read.
    global STAGE
    STAGE = "read-input"
    raw = inbox.readline(MAX_INPUT + 2)
    if not raw:
        return None
    request_id = None
    try:
        if len(raw) > MAX_INPUT + 1 or not raw.endswith(b"\n"):
            raise ValueError("invalid frame")
        payload = json.loads(raw)
        del raw
        request_id = payload.get("requestId")
        regions = payload.get("regions")
        if (payload.get("version") != 2 or type(request_id) is not int or request_id < 1
                or not isinstance(regions, list) or not 1 <= len(regions) <= 5):
            raise ValueError("invalid request")
        if startup_failure is not None:
            STAGE = startup_failure
            raise RuntimeError("engine unavailable")
        STAGE = "recognize"
        result = recognize(engine, regions)
        STAGE = "encode-output"
        data = json.dumps({"version": 2, "requestId": request_id, "ok": True, "regions": result},
                          ensure_ascii=False, allow_nan=False).encode("utf-8")
        if len(data) > MAX_OUTPUT:
            STAGE = "output-limit"
            raise ValueError("response too large")
    except Exception:
        data = json.dumps({"version": 2, "requestId": request_id if type(request_id) is int else None,
                           "ok": False, "code": "ocr-" + STAGE}).encode("utf-8")
        engine = None
    outbox.write(data + b"\n")
    outbox.flush()
    return engine


if __name__ == "__main__":
    # Suppress third-party diagnostics without retaining them in a growing buffer.
    protocol = sys.stdout.buffer
    with open(os.devnull, "w", encoding="utf-8") as sink:
        with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            # Warm up immediately. If loading fails, report only the stage
            # when a real request arrives, with that request's own identifier.
            failure = None
            try:
                model = load_engine()
            except Exception:
                model, failure = None, STAGE
            while True:
                model = serve_one(model, failure, sys.stdin.buffer, protocol)
                if model is None:
                    break
