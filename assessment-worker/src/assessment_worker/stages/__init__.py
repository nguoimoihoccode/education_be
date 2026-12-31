"""Stage modules for the assessment worker processor.

Each module owns one job stage (``seal``, ``template``, ``extract``/``grade``,
``export``). The public dispatcher and the backwards-compatible re-exports
live in ``assessment_worker.processor``.
"""
