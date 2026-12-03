from workers import Response, WorkerEntrypoint

# Guest `python` / `python3`. This is the Workers Python runtime (Pyodide),
# not CPython: no pip, no native extensions, and a smaller standard library.
# The host passes the script source; nothing here can see the guest disk.

class Default(WorkerEntrypoint):
    async def fetch(self, request):
        import json
        try:
            data = await request.json()
        except Exception as exc:
            return Response(json.dumps({"code": 1, "stdout": "", "stderr": "python: bad request: %s\n" % exc}))
        code = data.get("code") or ""
        argv = data.get("argv") or ["python"]
        filename = data.get("filename") or "<stdin>"
        out = []
        err = []
        status = 0
        try:
            import sys

            class Stream:
                def __init__(self, buf):
                    self.buf = buf

                def write(self, text):
                    self.buf.append(str(text))
                    return len(str(text))

                def flush(self):
                    return None

            sys.argv = list(argv)
            sys.stdout = Stream(out)
            sys.stderr = Stream(err)
            scope = {"__name__": "__main__", "__file__": filename}
            exec(compile(code, filename, "exec"), scope, scope)
        except SystemExit as exc:
            code_value = exc.code
            status = code_value if isinstance(code_value, int) else (0 if code_value is None else 1)
        except Exception:
            import traceback
            err.append(traceback.format_exc())
            status = 1
        return Response(json.dumps({"code": status, "stdout": "".join(out), "stderr": "".join(err)}))
