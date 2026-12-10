"""对第三方依赖打的小补丁。

只放「不改就会坏、且上游短期不会修」的那几条，每条都写清楚为什么。
`qq-upstream/` 的既定做法是「薄壳 + 钉住的发布版 SDK，坏的地方在自己这层兜住」，
所以补丁放在这里，而不是去改 `site-packages` 或 fork SDK。

当前只有一条：搜索响应模型。由 `routes/search.py` 显式经 `tolerate_search()` 使用。

**这一层是故意设计成「会自己过期」的**（见文件末尾《上游修好之后》）：
上游修好 → 补丁变成纯冗余，不影响任何行为，`describe()` 会提示可以删；
上游改名/删模型 → 补丁自动降级放行，不会把整个上游进程拖崩。
"""

from __future__ import annotations

import dataclasses
from typing import Any

from pydantic import Field

from qqmusic_api.models import search as _search_models
from qqmusic_api.models.request import Response

# ---------------------------------------------------------------------------
# 搜索响应里的展示型字段已被上游裁掉
#
# 2026-12-10 起，`music.search.SearchCgiService/DoSearchForQQMusicMobile`
# 只回 44 个歌曲字段。实测（10 种 search_type 全跑一遍）缺的是这些：
#
#   item_song    isonly / language / genre / index_cd / index_album / status
#                ov / es / sa / bpm / label / title_extra / desc / desc_icon
#                hotness_desc / content / protect / fav_show / vec_hotness / vf / vi
#   singer       songNum / albumNum / mvNum
#   item_album   hotness_desc / pic_icon / tag_list
#   selectors    type（部分项）、id（「翻唱」那项）、name（`{"type": 3}` 这类纯类型项）
#
# `qqmusic_api/models/search.py` 把它们全声明成必填，于是**每一种 search_type**
# 都在 pydantic 校验这一步直接炸：
#
#   pydantic_core._pydantic_core.ValidationError:
#       268 validation errors for SearchByTypeResponse
#
# 上游没修：`0.9.0` 是当前 PyPI 最新发布版；main 分支改的是 endpoint / typing，
# `models/search.py` 一行没动（`git diff v0.9.0 origin/main -- qqmusic_api/models/search.py` 为空）。
# 而搜索是网关首屏接口，等不了这个发布。
#
# 为什么是「子类 + 显式传入」，而不是运行时改 SDK 的必填标记：
# 那些 `FieldInfo` 会被父模型（`Song` / `Singer` / `Album`）共享，改了还要连带
# `model_rebuild` 一串容器才生效，等于替 SDK 重编译模型 —— 副作用不可控。
# 子类是纯增量：父模型一行不动，只会被这一个路由用到。
#
# **只放宽这份实测清单**。`id` / `mid` / `name` / `singer` / `album` / `file` / `pay` /
# `interval` / `title_main` 这些核心字段仍然必填 —— 万一上游把主键也裁了，
# 这里会照常抛错，而不是悄悄返回一堆空壳。
# ---------------------------------------------------------------------------


def _sdk_model(name: str) -> type:
    """按名字取 SDK 的模型当父类；取不到就退化成 `Response`。

    上游哪天改名/合并了模型，`compat` 不该在**导入期**就把整个 QQ 上游拖崩 ——
    那比搜索失败严重得多（`app.py` 导入 `routes.search`，一处 ImportError 全线起不来）。
    退化时字段会重新声明一遍，仍然可用；`describe()` 会把缺的模型名报出来。
    """
    model = getattr(_search_models, name, None)
    if isinstance(model, type) and issubclass(model, Response):
        return model
    return Response


class TolerantSongSearch(_sdk_model("SongSearch")):
    """上游已裁掉的那批歌曲展示字段，缺失时取空值。"""

    isonly: int = 0
    language: int = 0
    genre: int = 0
    index_cd: int = 0
    index_album: int = 0
    status: int = 0
    ov: int = 0
    es: str = ""
    sa: int = 0
    bpm: int = 0
    label: str = ""
    title_extra: str = ""
    desc: str = ""
    desc_icon: str = ""
    hotness_desc: str = ""
    content: str = ""
    protect: int = 0
    fav_show: str = ""
    vec_hotness: list[dict[str, Any]] = Field(default_factory=list)
    vf: list[float] = Field(default_factory=list)
    vi: list[int] = Field(default_factory=list)


class TolerantSingerSearch(_sdk_model("SingerSearch")):
    """`songNum` / `albumNum` / `mvNum` 在部分歌手条目里缺席，`subtitle` 同理。"""

    song_num: int = Field(0, validation_alias="songNum")
    album_num: int = Field(0, validation_alias="albumNum")
    mv_num: int = Field(0, validation_alias="mvNum")
    subtitle: str = ""


class TolerantAlbumSearch(_sdk_model("AlbumSearch")):
    """专辑搜索不再给热度文案、勋章图与标签列表。"""

    hotness_desc: str = ""
    pic_icon: str = ""
    tag_list: list[str] = Field(default_factory=list)
    singer_list: list = Field(default_factory=list)


class TolerantSongListSearch(_sdk_model("SongListSearch")):
    """歌单条目当前字段齐全，留个位置方便上游继续裁。"""


class TolerantMvSearch(_sdk_model("MvSearch")):
    """MV 条目当前字段齐全，留个位置方便上游继续裁。"""


class TolerantSearchSelector(_sdk_model("SearchSelector")):
    """`selectors` 里混着几种残缺项：`{"type": 3}`、`{"id": 1, "name": "获奖", "type": 17}`
    与「翻唱」那项（没有 id）。筛选项丢了只影响 UI 少一个下拉选项，不该让整次搜索失败。"""

    id: int = 0
    name: str = ""
    type: int = 0


class TolerantSearchByTypeResponse(_sdk_model("SearchByTypeResponse")):
    """各分类桶都允许缺席 —— 搜单曲时 `singer` / `album` 等桶本来就没有键。

    `jsonpath` 必须跟着重写：`Response._extract_jsonpath_fields` 是按字段元数据去
    原始载荷里取值的，子类不重写就取不到（会全成空列表）。
    """

    searchid: str = Field("", json_schema_extra={"jsonpath": "$.meta.searchid"})
    perpage: int = Field(0, json_schema_extra={"jsonpath": "$.meta.perpage"})
    nextpage: int = Field(0, json_schema_extra={"jsonpath": "$.meta.nextpage"})
    estimate_sum: int = Field(0, json_schema_extra={"jsonpath": "$.meta.estimate_sum"})
    total_num: int = Field(0, json_schema_extra={"jsonpath": "$.meta.sum"})
    song: list[TolerantSongSearch] = Field(
        default_factory=list, json_schema_extra={"jsonpath": "$.body.item_song"}
    )
    singer: list[TolerantSingerSearch] = Field(
        default_factory=list, json_schema_extra={"jsonpath": "$.body.singer"}
    )
    album: list[TolerantAlbumSearch] = Field(
        default_factory=list, json_schema_extra={"jsonpath": "$.body.item_album"}
    )
    songlist: list[TolerantSongListSearch] = Field(
        default_factory=list, json_schema_extra={"jsonpath": "$.body.item_songlist"}
    )
    user: list[dict[str, Any]] = Field(
        default_factory=list, json_schema_extra={"jsonpath": "$.body.item_user"}
    )
    audio_alum: list[TolerantAlbumSearch] = Field(
        default_factory=list, json_schema_extra={"jsonpath": "$.body.item_audio"}
    )
    mv: list[TolerantMvSearch] = Field(
        default_factory=list, json_schema_extra={"jsonpath": "$.body.item_mv"}
    )
    selectors: list[list[TolerantSearchSelector]] = Field(
        default_factory=list,
        json_schema_extra={"jsonpath": "$.body.multi_extern_info.selectors"},
    )


#: 子类 → 它本该继承的 SDK 模型名。
_OVERRIDDEN: dict[type, str] = {
    TolerantSongSearch: "SongSearch",
    TolerantSingerSearch: "SingerSearch",
    TolerantAlbumSearch: "AlbumSearch",
    TolerantSongListSearch: "SongListSearch",
    TolerantMvSearch: "MvSearch",
    TolerantSearchSelector: "SearchSelector",
    TolerantSearchByTypeResponse: "SearchByTypeResponse",
}


def _declared(child: type) -> set[str]:
    """子类**自己写进类体**的字段名。

    不能拿 `child.model_fields` 跟父类比 `is`：pydantic 会把父类的 `FieldInfo`
    复制一份进子类，继承来的字段与父类那份不是同一个对象，一比较就全成了「我们覆盖的」。
    类体里的 `__annotations__` 才是准的。
    """
    return set((vars(child).get("__annotations__") or {}).keys())


def _inherit_field_metadata() -> list[str]:
    """把 SDK 父类字段上的 `jsonpath` / `validation_alias` 接到我们的覆盖字段上。

    正常情况下这件事由继承自动完成，但覆盖字段是**新造**一份 `FieldInfo`，
    父类那份的元数据就丢了。当前 SDK 里这些被裁字段都没有 `jsonpath`
    （取值靠 JSON 键名直接对上），所以现在是无操作；可上游若改成 `jsonpath` 提取 ——
    例如把 `isonly` 挪进 `$.songinfo` —— 不接就会静默取到默认值：
    服务照常在跑，数据却全是空的。这一步让补丁在这种情况下也正确。
    """
    patched: list[str] = []
    for child, sdk_name in _OVERRIDDEN.items():
        base = getattr(_search_models, sdk_name, None)
        if not isinstance(base, type) or base not in child.__mro__:
            continue
        changed = False
        for name in _declared(child):
            cfield = child.model_fields.get(name)
            bfield = base.model_fields.get(name)
            if cfield is None or bfield is None:
                continue
            b_extra = bfield.json_schema_extra
            if isinstance(b_extra, dict) and "jsonpath" in b_extra:
                merged = dict(cfield.json_schema_extra) if isinstance(cfield.json_schema_extra, dict) else {}
                merged["jsonpath"] = b_extra["jsonpath"]
                cfield.json_schema_extra = merged
                patched.append(f"{child.__name__}.{name}")
                changed = True
            if bfield.validation_alias is not None and cfield.validation_alias != bfield.validation_alias:
                cfield.validation_alias = bfield.validation_alias
                patched.append(f"{child.__name__}.{name}(alias)")
                changed = True
        if changed:
            child.model_rebuild(force=True)
    return patched


_inherit_field_metadata()


def tolerate_search(request: Any) -> Any:
    """把 `search_by_type` 产出的请求描述符换成用容忍模型解析。

    `search_by_type` 返回的是 `ItemPaginatedCgiRequest`（带分页策略与条目提取器），
    `dataclasses.replace` 只换 `response_model`，其余原样保留。
    """
    return dataclasses.replace(request, response_model=TolerantSearchByTypeResponse)


def describe() -> dict[str, Any]:
    """给 `/health` 与自查用：补丁还在不在干活、上游是不是已经修好了。

    三种状态要分清，别混成一个「冗余」：
      * 仍在干活 —— 父类上还有必填字段被我们放开了；
      * 已经多余 —— 我们确实覆盖过，但父类自己也放开了（= 上游修好了）；
      * 纯占位 —— 压根没覆盖任何字段（`SongListSearch` / `MvSearch` 当前字段齐全），
        它们存在只是为了「上游继续裁的时候有个地方加」，不代表上游修好了。
    """

    def required(model: type) -> list[str]:
        return sorted(name for name, field in model.model_fields.items() if field.is_required())

    def overrides(child: type, base: type) -> dict[str, bool]:
        """`字段名 → 父类上是否必填`。只统计子类**类体里亲自声明**的字段。"""
        found: dict[str, bool] = {}
        for name in _declared(child):
            bfield = base.model_fields.get(name)
            if bfield is None:
                continue  # 父类没有这个字段，算不上「放开」
            found[name] = bfield.is_required()
        return found

    doing_work: dict[str, int] = {}
    unnecessary: list[str] = []
    passthrough: list[str] = []
    degraded: list[str] = []

    for child, sdk_name in _OVERRIDDEN.items():
        base = getattr(_search_models, sdk_name, None)
        if not isinstance(base, type) or base not in child.__mro__:
            degraded.append(sdk_name)
            continue
        our = overrides(child, base)
        if not our:  # 没有覆盖 = 纯占位
            passthrough.append(sdk_name)
            continue
        relaxed = sum(1 for was_required in our.values() if was_required)
        if relaxed:
            doing_work[sdk_name] = relaxed
        else:
            unnecessary.append(sdk_name)  # 覆盖过，但父类已经不要求了

    return {
        "patchNeeded": bool(doing_work),
        "relaxedCount": doing_work,
        # 非空 = 这些模型的补丁已经不起作用，可以考虑删掉（见文件末尾）
        "unnecessaryModels": unnecessary,
        "passthroughModels": passthrough,
        "missingSdkModels": degraded,
        "coreStillRequired": {
            name: required(getattr(_search_models, name))
            for name in ("SongSearch", "SingerSearch", "AlbumSearch", "SearchByTypeResponse")
            if isinstance(getattr(_search_models, name, None), type)
        },
    }


# ---------------------------------------------------------------------------
# 上游修好之后
#
# * 上游把字段补回来、但仍保留必填 → 一切照旧，补丁继续兜着，不冲突。
# * 上游把这些字段都改成带默认值 → 我们的覆盖与父类一致，补丁**纯冗余、无行为差异**；
#   `describe()` 的 `patchNeeded` 会变 False、`unnecessaryModels` 列出它们，
#   提示可以挑个版本把本文件删掉（删掉时记得同时把 `routes/search.py` 的
#   `tolerate_search()` 换回原调用）。
# * 上游给字段加了 `jsonpath` 提取 → `_inherit_field_metadata()` 已把元数据接过来。
# * 上游给字段换了语义/类型（例如 `isonly` 从 int 变 bool）→ 子类覆盖的类型会与父类
#   不一致，这是唯一需要人工看一眼的情况；`describe()` 看不出来，靠升级时跑冒烟。
# * 上游改名/删模型 → `_sdk_model()` 退化成 `Response`，补丁自动降级
#   （`missingSdkModels` 会报出来），QQ 上游照常起得来，只是搜索可能重新露出字段缺失。
# ---------------------------------------------------------------------------

__all__ = [
    "TolerantAlbumSearch",
    "TolerantMvSearch",
    "TolerantSearchByTypeResponse",
    "TolerantSearchSelector",
    "TolerantSingerSearch",
    "TolerantSongListSearch",
    "TolerantSongSearch",
    "describe",
    "tolerate_search",
]
