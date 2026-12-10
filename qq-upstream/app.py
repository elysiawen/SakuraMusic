"""自建 QQ 音乐上游服务。

为什么不用 QQMusicApi 仓库自带的 FastAPI web 层
-----------------------------------------------
那层是给 SDK 自己的调试与文档用的，参数声明与响应形状会跟着内部重构走（0.8.0 就把整套
端点迁到了声明式 `@cgi_endpoint`，web 层的参数声明也改过一次）。
这里改成直接依赖发布版 SDK，自己提供网关需要的那层 HTTP，路径与响应形状保持稳定，
于是 `gateway/src/upstream/qq.ts` 不必跟着 SDK 的内部重构改（它只认 `code === 0` 与那些字段名）。

启动：`python run.py`（见 run.py 的单 worker 说明）。
"""

from __future__ import annotations

import sys
from contextlib import asynccontextmanager

import qqmusic_api
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from qqmusic_api import BaseApiException
from starlette.exceptions import HTTPException as StarletteHTTPException

# 绝对导入：uvicorn 以顶层模块（`app:create_app`）加载本文件，
# 包内的相对导入会因为没有父包而失败；服务目录由 run.py 放进 sys.path。
from cache import response_cache
from envelope import fail, status_for
from mobile import mobile_sessions
from routes import album, login, mobile, recommend, search, singer, song, songlist, top, user
from session import qr_sessions

try:
    from compat import describe as describe_compat
except ImportError:  # pragma: no cover - 只在部署漏文件时走到
    # `compat.py` 是搜索的兜底补丁（见该文件）。万一部署时漏了它，
    # 这里**不能**让整个服务起不来 —— 缺了补丁最多是搜索报错，
    # 而 ImportError 会让 QQ 上游全线不可用（连 /health 都没有）。
    # 漏文件时 `/health` 的 compat 段会明确报出来。
    def describe_compat() -> dict[str, object]:  # type: ignore[misc]
        return {
            "patchNeeded": None,
            "error": "compat.py 缺失：搜索可能因上游裁剪字段而失败",
        }


@asynccontextmanager
async def lifespan(_: FastAPI):
    """关闭时把后台的扫码长连接一并收掉，别让 uvicorn 卡在等它们超时上。"""
    yield
    await mobile_sessions.shutdown()


def create_app() -> FastAPI:
    app = FastAPI(title="Sakura QQ Upstream", version="0.1.0", lifespan=lifespan)

    # ------------------------------ 异常 → 信封 ------------------------------
    # 与原 web 层同一套语义：HTTP 状态码承载「哪一类失败」，body 只给 {code:-1,msg}。
    @app.exception_handler(BaseApiException)
    async def _api_error(_: Request, exc: BaseApiException) -> JSONResponse:
        status = status_for(exc)
        return JSONResponse(status_code=status, content=fail(str(exc), status))

    @app.exception_handler(RequestValidationError)
    async def _validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        return JSONResponse(status_code=422, content=fail("请求参数校验失败", 422))

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        detail = exc.detail if isinstance(exc.detail, str) else str(exc.detail)
        return JSONResponse(status_code=exc.status_code, content=fail(detail, exc.status_code))

    @app.exception_handler(Exception)
    async def _unexpected(_: Request, exc: Exception) -> JSONResponse:
        # 未预期的异常必须留下痕迹：否则网关只会看到一句「服务器内部错误」。
        print(f"[qq-upstream] 未捕获异常 {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
        return JSONResponse(status_code=500, content=fail("服务器内部错误", 500))

    # -------------------------------- 路由 --------------------------------
    app.include_router(album.router)
    app.include_router(login.router)
    app.include_router(mobile.router)
    app.include_router(recommend.router)
    app.include_router(search.router)
    app.include_router(singer.router)
    app.include_router(song.router)
    app.include_router(songlist.router)
    app.include_router(top.router)
    app.include_router(user.router)

    @app.get("/health")
    async def health() -> dict[str, object]:
        """健康检查。

        特意把**实际加载的 SDK 版本与路径**报出来：我们刚被「以为用的是同一个上游、
        其实一个是发布版一个是 dev 分支」坑过，这个字段能让这种问题一眼可见。
        """
        return {
            "ok": True,
            "sdk": {
                "version": getattr(qqmusic_api, "__version__", "unknown"),
                "path": qqmusic_api.__file__,
            },
            "qrSessions": qr_sessions.size(),
            "mobileSessions": mobile_sessions.size(),
            # 兼容补丁的自查：`patchNeeded` 变 false 就说明上游自己修好了，
            # 可以挑个版本把 compat.py 删掉（见该文件末尾）。
            "compat": describe_compat(),
            # 与网易云上游的 /health 对齐：把缓存战绩也报出来（见 cache.ResponseCache.stats）。
            "cache": response_cache.stats(),
        }

    print(
        f"[qq-upstream] qqmusic_api {getattr(qqmusic_api, '__version__', 'unknown')} ({qqmusic_api.__file__})",
        flush=True,
    )
    return app
