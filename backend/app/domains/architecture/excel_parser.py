"""Native 17-sheet cloud-platform Excel & CSV parser/exporter for architecture resources."""
from __future__ import annotations

import csv
import hashlib
import io
import json
import re
from dataclasses import dataclass, field
from typing import Any

from openpyxl import Workbook, load_workbook

HOST_SHEET = "x86"
CONTAINER_SHEET = "container"
STORAGE_SHEET = "nfs"
PVC_SHEET = "pvc"
LB_SHEET = "lb"
EXTERNAL_SHEET = "external"

MIDDLEWARE_CATEGORIES: dict[str, tuple[str, str]] = {
    "mysql": ("database", "MySQL 数据库"),
    "drdb": ("database", "DRDB 分布式库"),
    "oceanbase": ("database", "OceanBase 数据库"),
    "pgdb": ("database", "PostgreSQL 数据库"),
    "redis": ("cache", "Redis 缓存"),
    "kafka": ("mq", "Kafka 消息队列"),
    "pulsar": ("mq", "Pulsar 消息队列"),
    "zookeeper": ("coordination", "Zookeeper 协调"),
    "esdb": ("search", "ES 搜索引擎"),
    "cdcsync": ("sync", "CDC 数据同步"),
    "syncSub": ("sync", "DataSync 订阅同步"),
    "syncPub": ("sync", "DataSync 发布同步"),
    "syncBat": ("sync", "DataSync 批量同步"),
    "metricsdb": ("metrics", "Metrics 指标监控"),
    "tsdb": ("metrics", "TSDB 时序库"),
    "lb": ("lb", "容器负载均衡 LB"),
}

MIDDLEWARE_SHEETS: tuple[str, ...] = tuple(MIDDLEWARE_CATEGORIES.keys())

SHEET_TEMPLATES: dict[str, tuple[list[str], list[str]]] = {
    "x86": (
        ["配置项id", "主机名", "是否信创", "管理ip", "业务ip", "管理ipv6", "业务ipv6", "子系统", "集群", "镜像", "系统名称", "所在物理机", "套餐", "地域", "区域", "应用用户", "APL", "APS", "创建时间"],
        ["ciid", "hostName", "isXc", "manageIp", "serviceIp", "manageIpV6", "serviceIpV6", "subSystemName", "cluster", "images", "systemName", "belongHostName", "setmeal", "siteName", "areaName", "user", "apl", "aps", "gmtCreate"],
    ),
    "mysql": (
        ["服务名称", "是否信创", "所属站点", "所属区域", "所属用户", "所属子系统", "访问地址", "部署架构", "性能套餐", "CPU架构", "表空间(GB)", "状态", "mysql版本", "proxy版本", "switchManage版本", "磁盘类型", "系统名称", "创建时间"],
        ["name", "isXc", "siteName", "areaName", "ownerName", "childSystemName", "addressIp", "architecture", "setmeal", "cpuArchitecture", "tableSpaceSize", "status", "mysqlVersion", "proxyVersion", "switchManagerVersion", "mysqlDirType", "parentSystemName", "createDate"],
    ),
    "redis": (
        ["服务名称", "是否信创", "所属站点", "所属区域", "所属用户", "所属子系统", "访问地址", "部署架构", "性能套餐", "CPU架构", "状态", "redis版本", "urproxy版本", "sentinel版本", "磁盘类型", "系统名称", "创建时间"],
        ["name", "isXc", "siteName", "areaName", "ownerName", "childSystemName", "addressIp", "architecture", "setmeal", "cpuArchitecture", "status", "redisVersion", "proxyVersion", "sentinelVersion", "redisDirType", "parentSystemName", "createDate"],
    ),
    "cdcsync": (
        ["服务名称", "是否信创", "所属站点", "所属区域", "所属用户", "所属系统", "所属子系统", "访问地址", "部署架构", "性能套餐", "CPU架构", "cdcsync版本号", "日志空间大小(GB)", "磁盘类型", "状态", "源服务所属站点", "源服务业务系统", "源服务子业务子系统", "源服务类型", "源服务名称", "目标服务所属站点", "目标服务业务系统", "目标服务业务子系统", "目标服务类型", "目标服务业名称", "创建时间"],
        ["name", "isXc", "siteName", "areaName", "ownerName", "parentSystemName", "childSystemName", "addressIp", "architecture", "setmeal", "cpuArchitecture", "version", "logSpaceSize", "cdcsyncDirType", "status", "sourceSiteName", "sourceSystemName", "sourceSubSystemName", "sourceType", "sourceName", "targetSiteName", "targetSystemName", "targetBusinessSubsystemName", "targetType", "targetName", "createDate"],
    ),
    "nfs": (
        ["管理ip", "业务ip", "主机名称", "nfs目录名称", "nfs大小", "已使用空间", "本地目录"],
        ["manageIp", "serviceIp", "hostName", "nfsDirectName", "nfsSize", "nfsDataSize", "nfsDirect"],
    ),
    "zookeeper": (
        ["服务名称", "是否信创", "所属站点", "所属区域", "所属用户", "所属系统", "所属子系统", "访问地址", "v6访问地址", "部署架构", "套餐", "CPU架构", "zookeeper版本号", "磁盘空间大小", "磁盘类型", "状态", "创建时间"],
        ["instanceName", "isXc", "siteName", "areaName", "ownerName", "systemName", "subsystemName", "addressIp", "zookeeperAddrsIpv6", "architecture", "zookeeperScales", "cpuArchitecture", "zookeeperVersions", "zookeeperDataDirSize", "zookeeperDirType", "status", "createDate"],
    ),
    "kafka": (
        ["服务名称", "是否信创", "所属站点", "所属区域", "所属用户", "所属系统", "所属子系统", "kafka访问地址", "kafka-v6访问地址", "zk访问地址", "zk-v6访问地址", "kafka部署架构", "kafka套餐", "CPU架构", "kafka版本号", "运行状态", "创建时间"],
        ["name", "isXc", "siteName", "areaName", "ownerName", "businessSystemName", "businessSubsystemName", "addressIp", "kafkaAddrsIpv6", "zookeeperAddrs", "zookeeperAddrsIpv6", "architecture", "setmeal", "cpuArchitecture", "kafkaVersions", "status", "createDate"],
    ),
    "external": (
        ["源IP", "对端系统", "对端IP", "对端端口"],
        ["sourceIp", "peerSystem", "peerIp", "peerPort"],
    ),
    "配额": (
        ["业务系统", "业务中心", "服务名", "安全域", "cpu(C)", "内存(G)", "实例数(个)", "服务", "网络"],
        ["businessSystemName", "businessCenter", "applicationName", "securityDomain", "minCpu", "minMemory", "pods", "networkName", "ipInfo"],
    ),
    "lb": (
        ["业务系统", "业务中心", "LB端口数量(组)", "LB地址", "LB关联的服务", "LB关联的service"],
        ["businessSystemName", "businessCenter", "lbPortNum", "lbIps", "applicationName", "svcPort"],
    ),
    "pvc": (
        ["业务系统", "业务中心", "pvc名称", "pvc大小", "pvc关联的服务"],
        ["businessSystemName", "businessCenter", "name", "capacitySize", "applicationName"],
    ),
}

for _mw_sheet, _cn_prefix, _ver_key in (
    ("esdb", "esdb", "versions"),
    ("pulsar", "pulsar", "versions"),
    ("metricsdb", "metricsdb", "versions"),
    ("tsdb", "tsdb", "versions"),
    ("pgdb", "pgdb", "versions"),
    ("oceanbase", "oceanbase", "versions"),
    ("syncSub", "syncSub", "versions"),
    ("syncPub", "syncPub", "versions"),
    ("syncBat", "syncBat", "versions"),
):
    SHEET_TEMPLATES[_mw_sheet] = (
        ["服务名称", "是否信创", "所属站点", "所属区域", "所属用户", "所属系统", "所属子系统", f"{_cn_prefix}访问地址", f"{_cn_prefix}部署架构", f"{_cn_prefix}套餐", "表空间(GB)", "CPU架构", "运行状态", f"{_cn_prefix}版本号", "磁盘类型", "创建时间"],
        ["name", "isXc", "siteName", "areaName", "ownerName", "businessSystemName", "businessSubsystemName", "addressIp", "architecture", "setmeal", "diskSizes", "cpuArchitecture", "status", _ver_key, "diskType", "createdate"],
    )

SHEET_TEMPLATES["drdb"] = (
    ["服务名称", "是否信创", "所属站点", "所属区域", "所属用户", "所属系统", "所属子系统", "drdb访问地址", "drdb部署架构", "drdb套餐", "CPU架构", "运行状态", "drdb版本号", "代理版本号", "SM版本", "创建时间"],
    ["name", "isXc", "siteName", "areaName", "ownerName", "businessSystemName", "businessSubsystemName", "addressIp", "architecture", "setmeal", "cpuArchitecture", "status", "drdbMetadataVersions", "drdbProxyVersions", "drdbSMVersions", "createdate"],
)


@dataclass
class ParsedWorkbook:
    hosts: list[dict[str, Any]] = field(default_factory=list)
    middlewares: list[dict[str, Any]] = field(default_factory=list)
    storages: list[dict[str, Any]] = field(default_factory=list)
    external_relations: list[dict[str, Any]] = field(default_factory=list)
    non_empty_sheets: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def _str(val: Any) -> str:
    if val is None:
        return ""
    return str(val).strip()


def _clean_header(raw: Any) -> str:
    text = _str(raw)
    if not text:
        return ""
    return re.sub(r"[\u200b\ufeff\xa0]", "", text).strip()


def _normalize_json_quotes(text: str) -> str:
    return (
        text.replace("\u201c", '"')
        .replace("\u201d", '"')
        .replace("\u2018", "'")
        .replace("\u2019", "'")
        .replace("，", ",")
    )


def _flatten_json_items(val: Any) -> list[str]:
    if isinstance(val, list):
        out: list[str] = []
        for item in val:
            out.extend(_flatten_json_items(item))
        return out
    s = _str(val)
    return [s] if s else []


def _parse_list_cell(raw: Any) -> list[str]:
    text = _str(raw)
    if not text:
        return []
    if text.startswith("[") and text.endswith("]"):
        normalized = _normalize_json_quotes(text)
        for candidate in (text, normalized):
            try:
                loaded = json.loads(candidate)
                if isinstance(loaded, list):
                    return _flatten_json_items(loaded)
            except Exception:  # noqa: BLE001
                pass
        inner = normalized[1:-1].strip()
        if not inner:
            return []
        parts = [p.strip().strip('"').strip("'").strip() for p in re.split(r"[,;\n]+", inner)]
        return [p for p in parts if p]
    return [part.strip().strip('"').strip("'").strip() for part in text.replace("\n", ",").split(",") if part.strip().strip('"').strip("'").strip()]


def _parse_scalar_cell(raw: Any) -> str:
    text = _str(raw)
    if not text:
        return ""
    if text.startswith("[") and text.endswith("]"):
        items = _parse_list_cell(text)
        return ", ".join(items)
    return text

def _build_col_map(rows: list[list[Any]]) -> tuple[dict[str, int], int]:
    """Return mapping of normalized header keys -> col index, and data start row index."""
    if not rows:
        return {}, 0
    row0 = [_clean_header(c) for c in rows[0]]
    row1 = [_clean_header(c) for c in rows[1]] if len(rows) > 1 else []
    two_row = False
    if row1:
        ident_hits = sum(1 for c in row1 if c and re.match(r"^[A-Za-z][A-Za-z0-9_]*$", c))
        non_empty = len([c for c in row1 if c])
        if ident_hits >= max(2, non_empty // 2):
            two_row = True

    def _register(cmap: dict[str, int], row_vals: list[str]) -> None:
        for idx, val in enumerate(row_vals):
            key = val.lower()
            if key and key not in cmap:
                cmap[key] = idx
            compact = re.sub(r"\s+", "", key)
            if compact and compact not in cmap:
                cmap[compact] = idx

    col_map: dict[str, int] = {}
    if two_row:
        _register(col_map, row1)
        _register(col_map, row0)
        return col_map, 2

    _register(col_map, row0)
    return col_map, 1


def _pick(row: list[Any], col_map: dict[str, int], *keys: str) -> Any:
    for k in keys:
        lk = k.lower()
        idx = col_map.get(lk)
        if idx is None:
            idx = col_map.get(re.sub(r"\s+", "", lk))
        if idx is not None and idx < len(row):
            val = row[idx]
            if val is not None and _str(val) != "":
                return val
    return ""


def _parse_x86_row(row: list[Any], col_map: dict[str, int]) -> dict[str, Any] | None:
    ciid = _str(_pick(row, col_map, "ciid", "配置项id"))
    host_name = _str(_pick(row, col_map, "hostName", "主机名"))
    service_ip = _str(_pick(row, col_map, "serviceIp", "业务ip"))
    manage_ip = _str(_pick(row, col_map, "manageIp", "管理ip"))
    if not any((ciid, host_name, service_ip, manage_ip)):
        return None
    if not ciid:
        ciid = f"ip:{service_ip or manage_ip or host_name}"
    return {
        "ciid": ciid,
        "resource_type": "vm",
        "host_name": host_name or service_ip or ciid,
        "manage_ip": manage_ip,
        "service_ip": service_ip,
        "manage_ipv6": _str(_pick(row, col_map, "manageIpV6", "管理ipv6")),
        "service_ipv6": _str(_pick(row, col_map, "serviceIpV6", "业务ipv6")),
        "is_xc": _str(_pick(row, col_map, "isXc", "是否信创")),
        "sub_system_name": _str(_pick(row, col_map, "subSystemName", "子系统")),
        "cluster": _str(_pick(row, col_map, "cluster", "集群")),
        "images": _str(_pick(row, col_map, "images", "镜像")),
        "raw_system_name": _str(_pick(row, col_map, "systemName", "系统名称")),
        "belong_host_name": _str(_pick(row, col_map, "belongHostName", "所在物理机")),
        "setmeal": _str(_pick(row, col_map, "setmeal", "套餐")),
        "site_name": _str(_pick(row, col_map, "siteName", "地域")),
        "area_name": _str(_pick(row, col_map, "areaName", "区域")),
        "app_user": _str(_pick(row, col_map, "user", "应用用户")),
        "apl": _str(_pick(row, col_map, "apl", "APL")),
        "aps": _str(_pick(row, col_map, "aps", "APS")),
        "gmt_create": _str(_pick(row, col_map, "gmtCreate", "创建时间")),
        "extra_attrs": {},
    }

def _parse_nfs_row(row: list[Any], col_map: dict[str, int]) -> dict[str, Any] | None:
    nfs_direct_name = _str(_pick(row, col_map, "nfsDirectName", "nfs目录名称"))
    if not nfs_direct_name:
        return None
    manage_ips = _parse_list_cell(_pick(row, col_map, "manageIp", "管理ip"))
    service_ips = _parse_list_cell(_pick(row, col_map, "serviceIp", "业务ip"))
    host_names = _parse_list_cell(_pick(row, col_map, "hostName", "主机名称"))
    count = max(len(manage_ips), len(service_ips), len(host_names))
    mount_hosts = []
    for i in range(count):
        mount_hosts.append({
            "host_name": host_names[i] if i < len(host_names) else "",
            "service_ip": service_ips[i] if i < len(service_ips) else "",
            "manage_ip": manage_ips[i] if i < len(manage_ips) else "",
        })
    return {
        "storage_type": "nfs",
        "nfs_direct_name": nfs_direct_name,
        "local_dir": _str(_pick(row, col_map, "nfsDirect", "本地目录")),
        "nfs_size": _str(_pick(row, col_map, "nfsSize", "nfs大小")),
        "nfs_data_size": _str(_pick(row, col_map, "nfsDataSize", "已使用空间")),
        "mount_hosts": mount_hosts,
        "extra_attrs": {},
    }


def _parse_middleware_row(mw_type: str, row: list[Any], col_map: dict[str, int]) -> dict[str, Any] | None:
    name = _str(_pick(row, col_map, "name", "instanceName", "服务名称"))
    if not name:
        return None
    endpoints = _parse_list_cell(_pick(
        row, col_map,
        "addressIp", "drdbAddrs", "drdbProxyAddrs", "proxyAddress",
        f"{mw_type}访问地址", "访问地址", "代理访问地址",
    ))
    endpoints_v6 = _parse_list_cell(_pick(row, col_map, "kafkaAddrsIpv6", "zookeeperAddrsIpv6", "v6访问地址"))
    version = _parse_scalar_cell(_pick(
        row, col_map,
        f"{mw_type}Version", f"{mw_type}Versions", "versions", "version",
        "mysqlVersion", "redisVersion", "zookeeperVersions", "kafkaVersions",
        "drdbMetadataVersions", f"{mw_type}版本号",
    ))
    disk_size = _parse_scalar_cell(_pick(
        row, col_map,
        "tableSpaceSize", "diskSizes", "zookeeperDataDirSize", "logSpaceSize",
        "表空间(GB)", "磁盘空间大小", "日志空间大小(GB)",
    ))
    disk_type = _str(_pick(
        row, col_map,
        "diskType", "mysqlDirType", "redisDirType", "zookeeperDirType", "cdcsyncDirType", "磁盘类型",
    ))
    extra: dict[str, Any] = {}
    for extra_key, aliases in (
        ("proxy_version", ("proxyVersion", "proxy版本", "urproxy版本", "drdbProxyVersions", "代理版本号")),
        ("sentinel_version", ("sentinelVersion", "sentinel版本")),
        ("switch_manager_version", ("switchManagerVersion", "switchManage版本", "drdbSMVersions", "SM版本")),
        ("zookeeper_addrs", ("zookeeperAddrs", "zk访问地址")),
        ("source_name", ("sourceName", "源服务名称")),
        ("target_name", ("targetName", "目标服务业名称")),
    ):
        val = _parse_scalar_cell(_pick(row, col_map, *aliases))
        if val:
            extra[extra_key] = val
    child_sys = _str(_pick(row, col_map, "childSystemName", "businessSubsystemName", "subsystemName", "所属子系统"))
    return {
        "mw_type": mw_type,
        "name": name,
        "display_name": child_sys or name,
        "endpoints": endpoints,
        "endpoints_v6": endpoints_v6,
        "architecture": _parse_scalar_cell(_pick(row, col_map, "architecture", f"{mw_type}Architecture", f"{mw_type}部署架构", "部署架构", "架构")),
        "setmeal": _parse_scalar_cell(_pick(row, col_map, "setmeal", "zookeeperScales", f"{mw_type}Scales", f"{mw_type}Setmeal", f"{mw_type}套餐", "性能套餐", "套餐")),
        "cpu_arch": _str(_pick(row, col_map, "cpuArchitecture", "CPU架构")),
        "version": version,
        "disk_size_gb": disk_size,
        "disk_type": disk_type,
        "is_xc": _str(_pick(row, col_map, "isXc", "是否信创")),
        "site_name": _str(_pick(row, col_map, "siteName", "所属站点")),
        "area_name": _str(_pick(row, col_map, "areaName", "所属区域")),
        "owner_name": _str(_pick(row, col_map, "ownerName", "所属用户")),
        "child_system_name": child_sys,
        "raw_system_name": _str(_pick(row, col_map, "parentSystemName", "businessSystemName", "systemName", "系统名称", "所属系统")),
        "health_status": _str(_pick(row, col_map, "status", "运行状态", "状态")),
        "gmt_create": _str(_pick(row, col_map, "createDate", "createdate", "创建时间")),
        "extra_attrs": extra,
    }


def _split_tokens(raw: Any) -> list[str]:
    text = _str(raw)
    if not text:
        return []
    seen: set[str] = set()
    out: list[str] = []
    for part in re.split(r"[\r\n,;，；\s]+", text):
        p = part.strip()
        if p and p not in seen:
            seen.add(p)
            out.append(p)
    return out


def _format_num(val: float) -> str:
    if abs(val - round(val)) < 1e-6:
        return str(int(round(val)))
    return f"{val:.2f}".rstrip("0").rstrip(".")


def _parse_float(raw: Any) -> float | None:
    text = _str(raw)
    if not text:
        return None
    try:
        return float(text)
    except ValueError:
        return None


def _compute_container_setmeal(cpu_raw: Any, mem_raw: Any, pods_raw: Any) -> tuple[str, str, str]:
    cpu = _parse_float(cpu_raw) or 0.0
    mem = _parse_float(mem_raw) or 0.0
    pods = _parse_float(pods_raw) or 0.0
    div = pods if pods > 0 else 1.0
    per_cpu = cpu / div if cpu > 0 else 0.0
    per_mem = mem / div if mem > 0 else 0.0
    per_cpu_s = _format_num(per_cpu) if per_cpu > 0 else ""
    per_mem_s = _format_num(per_mem) if per_mem > 0 else ""
    if per_cpu_s and per_mem_s:
        return f"{per_cpu_s}C{per_mem_s}G", per_cpu_s, per_mem_s
    if per_cpu_s:
        return f"{per_cpu_s}C", per_cpu_s, per_mem_s
    if per_mem_s:
        return f"{per_mem_s}G", per_cpu_s, per_mem_s
    return "", per_cpu_s, per_mem_s


def _build_container_ciid(app_name: str, ip: str, network_name: str, row_idx: int) -> str:
    raw = f"ctr:{app_name}:{ip}" if ip else f"ctr:{app_name}:{network_name or 'noip'}:{row_idx}"
    if len(raw) <= 64:
        return raw
    digest = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:12]
    suffix = ip or str(row_idx)
    return f"ctr:{digest}:{suffix}"[:64]


def _is_container_header(col_map: dict[str, int]) -> bool:
    has_app = any(k in col_map for k in ("applicationname", "服务名"))
    has_quota = any(k in col_map for k in ("mincpu", "minmemory", "pods", "ipinfo", "cpu(c)", "实例数(个)"))
    return has_app and has_quota


def _is_lb_header(col_map: dict[str, int]) -> bool:
    return any(k in col_map for k in ("lbips", "lb地址", "lbportnum"))


def _is_pvc_header(col_map: dict[str, int]) -> bool:
    has_size = any(k in col_map for k in ("capacitysize", "pvc大小"))
    has_name = any(k in col_map for k in ("pvc名称", "name"))
    return has_size and has_name


def _parse_container_rows(row: list[Any], col_map: dict[str, int], row_idx: int) -> list[dict[str, Any]]:
    app_name = _str(_pick(row, col_map, "applicationName", "服务名"))
    ip_raw = _str(_pick(row, col_map, "ipInfo", "容器ip", "ip", "网络"))
    network_name = _str(_pick(row, col_map, "networkName", "网络名", "网络名称", "服务"))
    if not app_name and not ip_raw:
        return []
    ips = _split_tokens(ip_raw) or [""]
    business_sys = _str(_pick(row, col_map, "businessSystemName", "业务系统"))
    business_center = _str(_pick(row, col_map, "businessCenter", "业务中心"))
    security_domain = _str(_pick(row, col_map, "securityDomain", "安全域"))
    cpu_raw = _pick(row, col_map, "minCpu", "cpu(C)", "cpu")
    mem_raw = _pick(row, col_map, "minMemory", "内存(G)", "内存")
    pods_raw = _pick(row, col_map, "pods", "实例数(个)", "实例数")
    setmeal, per_cpu_s, per_mem_s = _compute_container_setmeal(cpu_raw, mem_raw, pods_raw)
    pods_val = _parse_float(pods_raw)
    pods_int = int(round(pods_val)) if pods_val is not None else 0
    resolved_name = app_name or ips[0]
    items: list[dict[str, Any]] = []
    for ip in ips:
        ciid = _build_container_ciid(resolved_name, ip, network_name, row_idx)
        items.append({
            "ciid": ciid,
            "resource_type": "container",
            "host_name": resolved_name,
            "manage_ip": "",
            "service_ip": ip,
            "manage_ipv6": "",
            "service_ipv6": "",
            "is_xc": "",
            "sub_system_name": resolved_name,
            "cluster": network_name,
            "images": "",
            "raw_system_name": business_sys,
            "belong_host_name": "",
            "setmeal": setmeal,
            "site_name": business_center,
            "area_name": security_domain,
            "app_user": "",
            "apl": "",
            "aps": "",
            "gmt_create": "",
            "extra_attrs": {
                "application_name": resolved_name,
                "security_domain": security_domain,
                "network_name": network_name,
                "business_center": business_center,
                "total_cpu": _str(cpu_raw),
                "total_memory": _str(mem_raw),
                "pods": pods_int,
                "per_pod_cpu": per_cpu_s,
                "per_pod_memory": per_mem_s,
            },
        })
    return items


def _parse_lb_row(row: list[Any], col_map: dict[str, int]) -> dict[str, Any] | None:
    endpoints = _parse_list_cell(_pick(row, col_map, "lbIps", "LB地址"))
    app_name = _str(_pick(row, col_map, "applicationName", "LB关联的服务", "服务名"))
    if not endpoints and not app_name:
        return None
    port = ""
    if endpoints and ":" in endpoints[0]:
        port = endpoints[0].rsplit(":", 1)[1].strip()
    svc_port = _str(_pick(row, col_map, "svcPort", "LB关联的service"))
    lb_port_num = _str(_pick(row, col_map, "lbPortNum", "LB端口数量(组)"))
    business_sys = _str(_pick(row, col_map, "businessSystemName", "业务系统"))
    business_center = _str(_pick(row, col_map, "businessCenter", "业务中心"))
    if app_name:
        name = f"{app_name}:{port}" if port else app_name
        display_name = f"{app_name} (svc:{svc_port})" if svc_port else app_name
    else:
        name = f"lb:{endpoints[0]}"
        display_name = f"容器 LB ({port})" if port else endpoints[0]
    name = name[:128]
    return {
        "mw_type": LB_SHEET,
        "name": name,
        "display_name": display_name[:255],
        "endpoints": endpoints,
        "endpoints_v6": [],
        "architecture": f"LB {lb_port_num}组" if lb_port_num else "LB",
        "setmeal": "",
        "cpu_arch": "",
        "version": "",
        "disk_size_gb": "",
        "disk_type": "",
        "is_xc": "",
        "site_name": business_center,
        "area_name": "",
        "owner_name": "",
        "child_system_name": app_name,
        "raw_system_name": business_sys,
        "health_status": "",
        "gmt_create": "",
        "extra_attrs": {
            "lb_port_num": lb_port_num,
            "application_name": app_name,
            "svc_port": svc_port,
        },
    }


def _parse_pvc_row(row: list[Any], col_map: dict[str, int]) -> dict[str, Any] | None:
    pvc_name = _str(_pick(row, col_map, "name", "pvc名称"))
    if not pvc_name:
        return None
    capacity = _str(_pick(row, col_map, "capacitySize", "pvc大小"))
    apps = _split_tokens(_pick(row, col_map, "applicationName", "pvc关联的服务"))
    business_sys = _str(_pick(row, col_map, "businessSystemName", "业务系统"))
    business_center = _str(_pick(row, col_map, "businessCenter", "业务中心"))
    return {
        "storage_type": "pvc",
        "nfs_direct_name": pvc_name[:255],
        "local_dir": "",
        "nfs_size": capacity[:128],
        "nfs_data_size": "",
        "mount_hosts": [{"host_name": a, "service_ip": "", "manage_ip": ""} for a in apps],
        "extra_attrs": {
            "business_system": business_sys,
            "business_center": business_center,
            "application_names": apps,
        },
    }


def _is_external_header(col_map: dict[str, int]) -> bool:
    has_peer = any(k in col_map for k in ("对端系统", "peersystem", "外部系统", "对端系统名"))
    has_ip = any(k in col_map for k in ("源ip", "sourceip", "对端ip", "目标ip", "peerip", "targetip"))
    return has_peer and has_ip


def _parse_external_row(row: list[Any], col_map: dict[str, int]) -> dict[str, Any] | None:
    raw_peer = _str(_pick(row, col_map, "peerSystem", "对端系统", "外部系统", "对端系统名"))
    peer_name = re.sub(r"\s+", " ", raw_peer).strip()
    if not peer_name:
        return None
    source_ips = _split_tokens(_pick(row, col_map, "sourceIp", "源IP", "源ip"))
    target_ips = _split_tokens(_pick(row, col_map, "peerIp", "targetIp", "对端IP", "对端ip", "目标IP", "目标ip"))
    port_raw = _str(_pick(row, col_map, "peerPort", "targetPort", "对端端口", "目标端口", "端口"))
    ports = [p.strip() for p in re.split(r"[\r\n,;，；\s]+", port_raw) if p.strip()]
    return {
        "peer_system_name": peer_name,
        "source_ips": source_ips,
        "target_ips": target_ips,
        "ports": ports,
    }


def _ip_prefix24(raw: str) -> str:
    m = re.match(r"^(\d{1,3}\.\d{1,3}\.\d{1,3})\.", (raw or "").strip())
    return m.group(1) if m else ""


def resolve_external_systems_from_relations(
    raw_relations: list[dict[str, Any]],
    vm_ips: list[str],
) -> list[dict[str, Any]]:
    """Keep only peer IPs whose /24 subnet differs from the system's VM IPs, and merge by peer system name."""
    vm_prefixes = {p for ip in vm_ips if (p := _ip_prefix24(ip))}
    merged: dict[str, dict[str, Any]] = {}
    for rel in raw_relations:
        name = rel["peer_system_name"]
        src_ips: list[str] = rel.get("source_ips") or []
        dst_ips: list[str] = rel.get("target_ips") or []
        src_local = bool(vm_prefixes) and any(_ip_prefix24(ip) in vm_prefixes for ip in src_ips)
        dst_local = bool(vm_prefixes) and any(_ip_prefix24(ip) in vm_prefixes for ip in dst_ips)

        if src_local and not dst_local:
            kept_ips = dst_ips
            row_dir = "downstream"
        elif dst_local and not src_local:
            kept_ips = src_ips
            row_dir = "upstream"
        else:
            non_local = [ip for ip in (*dst_ips, *src_ips) if _ip_prefix24(ip) not in vm_prefixes]
            kept_ips = non_local
            row_dir = "downstream"

        bucket = merged.get(name)
        if bucket is None:
            bucket = {
                "peer_system_name": name,
                "direction": row_dir,
                "peer_ips": [],
                "peer_ports": [],
                "_seen_ips": set(),
                "_seen_ports": set(),
                "_dirs": {row_dir},
            }
            merged[name] = bucket
        else:
            bucket["_dirs"].add(row_dir)

        for ip in kept_ips:
            if ip not in bucket["_seen_ips"]:
                bucket["_seen_ips"].add(ip)
                bucket["peer_ips"].append(ip)
        for pt in rel.get("ports") or []:
            if pt not in bucket["_seen_ports"]:
                bucket["_seen_ports"].add(pt)
                bucket["peer_ports"].append(pt)

    out: list[dict[str, Any]] = []
    for item in merged.values():
        dirs = item.pop("_dirs")
        item.pop("_seen_ips")
        item.pop("_seen_ports")
        if len(dirs) > 1 or "双向" in item["peer_system_name"]:
            item["direction"] = "bidirectional"
        out.append(item)
    return out


def _parse_sheet_rows(sheet_name: str, rows: list[list[Any]], result: ParsedWorkbook) -> None:
    if not rows:
        return
    col_map, start_idx = _build_col_map(rows)
    if start_idx >= len(rows):
        return
    lower_map = {s.lower(): s for s in (HOST_SHEET, CONTAINER_SHEET, STORAGE_SHEET, PVC_SHEET, EXTERNAL_SHEET, *MIDDLEWARE_SHEETS)}
    lower_map.update({
        "network": EXTERNAL_SHEET,
        "网络访问关系": EXTERNAL_SHEET,
        "配额": CONTAINER_SHEET,
        "容器": CONTAINER_SHEET,
        "容器配额": CONTAINER_SHEET,
        "quota": CONTAINER_SHEET,
    })
    canonical = lower_map.get(sheet_name.strip().lower())
    if not canonical:
        if _is_container_header(col_map):
            canonical = CONTAINER_SHEET
        elif _is_lb_header(col_map):
            canonical = LB_SHEET
        elif _is_pvc_header(col_map):
            canonical = PVC_SHEET
        elif _is_external_header(col_map):
            canonical = EXTERNAL_SHEET
    if not canonical:
        result.warnings.append(f"忽略未识别的 Sheet: {sheet_name}")
        return

    parsed_count = 0
    for idx, row in enumerate(rows[start_idx:], start=start_idx + 1):
        if not any(_str(c) for c in row):
            continue
        if canonical == HOST_SHEET:
            item = _parse_x86_row(row, col_map)
            if item:
                result.hosts.append(item)
                parsed_count += 1
            else:
                result.warnings.append(f"{canonical} 第 {idx} 行缺少有效标识，已跳过")
        elif canonical == CONTAINER_SHEET:
            items = _parse_container_rows(row, col_map, idx)
            if items:
                result.hosts.extend(items)
                parsed_count += len(items)
            else:
                result.warnings.append(f"配额 第 {idx} 行缺少服务名或容器 IP，已跳过")
        elif canonical == STORAGE_SHEET:
            item = _parse_nfs_row(row, col_map)
            if item:
                result.storages.append(item)
                parsed_count += 1
            else:
                result.warnings.append(f"{canonical} 第 {idx} 行缺少 nfsDirectName，已跳过")
        elif canonical == PVC_SHEET:
            item = _parse_pvc_row(row, col_map)
            if item:
                result.storages.append(item)
                parsed_count += 1
            else:
                result.warnings.append(f"{canonical} 第 {idx} 行缺少 pvc 名称，已跳过")
        elif canonical == LB_SHEET:
            item = _parse_lb_row(row, col_map)
            if item:
                result.middlewares.append(item)
                parsed_count += 1
            else:
                result.warnings.append(f"{canonical} 第 {idx} 行缺少 LB 地址或关联服务，已跳过")
        elif canonical == EXTERNAL_SHEET:
            item = _parse_external_row(row, col_map)
            if item:
                result.external_relations.append(item)
                parsed_count += 1
            else:
                result.warnings.append(f"{canonical} 第 {idx} 行缺少对端系统名称，已跳过")
        else:
            item = _parse_middleware_row(canonical, row, col_map)
            if item:
                result.middlewares.append(item)
                parsed_count += 1
            else:
                result.warnings.append(f"{canonical} 第 {idx} 行缺少服务名称，已跳过")
    if parsed_count > 0 and canonical not in result.non_empty_sheets:
        result.non_empty_sheets.append(canonical)


def _dedupe_parsed_workbook(result: ParsedWorkbook) -> None:
    if result.hosts:
        by_ciid: dict[str, dict[str, Any]] = {}
        dup_hosts = 0
        for item in result.hosts:
            key = item["ciid"]
            if key in by_ciid:
                dup_hosts += 1
            by_ciid[key] = item
        if dup_hosts:
            has_ctr = any(x.get("resource_type") == "container" for x in by_ciid.values())
            label = "x86/容器" if has_ctr else "x86"
            result.hosts = list(by_ciid.values())
            result.warnings.append(f"{label} 存在 {dup_hosts} 条重复配置项 ID，已按最后一行去重合并")

    if result.middlewares:
        by_mw: dict[tuple[str, str], dict[str, Any]] = {}
        dup_mws = 0
        for item in result.middlewares:
            key = (item["mw_type"], item["name"])
            if key in by_mw:
                dup_mws += 1
            by_mw[key] = item
        if dup_mws:
            result.middlewares = list(by_mw.values())
            result.warnings.append(f"中间件 Sheet 存在 {dup_mws} 条重复服务名称，已按最后一行去重合并")

    if result.storages:
        by_stg: dict[str, dict[str, Any]] = {}
        dup_stgs = 0
        for item in result.storages:
            key = item["nfs_direct_name"]
            prev = by_stg.get(key)
            if prev is None:
                by_stg[key] = item
            else:
                dup_stgs += 1
                seen = {(m.get("host_name", ""), m.get("service_ip", ""), m.get("manage_ip", "")) for m in prev["mount_hosts"]}
                for m in item.get("mount_hosts") or []:
                    sig = (m.get("host_name", ""), m.get("service_ip", ""), m.get("manage_ip", ""))
                    if sig not in seen:
                        seen.add(sig)
                        prev["mount_hosts"].append(m)
                for field_name in ("local_dir", "nfs_size", "nfs_data_size"):
                    if not prev.get(field_name) and item.get(field_name):
                        prev[field_name] = item[field_name]
        if dup_stgs:
            result.storages = list(by_stg.values())
            result.warnings.append(f"nfs 存在 {dup_stgs} 条同目录多行挂载记录，已自动合并挂载主机列表")


def parse_workbook_bytes(content: bytes, filename: str, *, csv_sheet_type: str | None = None) -> ParsedWorkbook:
    result = ParsedWorkbook()
    ext = (filename or "").rsplit(".", 1)[-1].lower()
    if ext == "csv":
        sheet_type = (csv_sheet_type or HOST_SHEET).strip()
        text = None
        for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk"):
            try:
                text = content.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            raise ValueError("CSV 文件编码无法识别，请使用 UTF-8 或 GBK")
        rows = list(csv.reader(io.StringIO(text)))
        _parse_sheet_rows(sheet_type, rows, result)
        _dedupe_parsed_workbook(result)
        return result

    if ext not in ("xlsx", "xlsm"):
        raise ValueError("仅支持 .xlsx / .csv 格式资源文件")
    try:
        wb = load_workbook(io.BytesIO(content), data_only=True, read_only=False)
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"无法解析 Excel 文件，请确认是有效的 .xlsx/.xlsm 文件（非加密/损坏或旧版 .xls）：{exc}") from exc
    try:
        for name in wb.sheetnames:
            ws = wb[name]
            rows = [list(r) for r in ws.iter_rows(values_only=True)]
            _parse_sheet_rows(name, rows, result)
    finally:
        wb.close()
    _dedupe_parsed_workbook(result)
    return result


def build_template_workbook() -> bytes:
    wb = Workbook()
    first = True
    for sheet_name, (cn_row, en_row) in SHEET_TEMPLATES.items():
        ws = wb.active if first else wb.create_sheet(title=sheet_name)
        if first:
            ws.title = sheet_name
            first = False
        ws.append(cn_row)
        ws.append(en_row)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def project_sheet_rows(
    sheet_name: str,
    en_row: list[str],
    *,
    vm_hosts: list[dict[str, Any]],
    ctr_hosts: list[dict[str, Any]],
    mw_by_type: dict[str, list[dict[str, Any]]],
    nfs_storages: list[dict[str, Any]],
    pvc_storages: list[dict[str, Any]],
    externals: list[dict[str, Any]],
    for_pdf: bool = False,
) -> list[list[Any]]:
    sep = "\n" if for_pdf else ","
    if sheet_name == HOST_SHEET:
        return [
            [
                h.get("ciid", ""), h.get("host_name", ""), h.get("is_xc", ""),
                h.get("manage_ip", ""), h.get("service_ip", ""), h.get("manage_ipv6", ""),
                h.get("service_ipv6", ""), h.get("sub_system_name", ""), h.get("cluster", ""),
                h.get("images", ""), h.get("raw_system_name", ""), h.get("belong_host_name", ""),
                h.get("setmeal", ""), h.get("site_name", ""), h.get("area_name", ""),
                h.get("app_user", ""), h.get("apl", ""), h.get("aps", ""), h.get("gmt_create", ""),
            ]
            for h in vm_hosts
        ]
    if sheet_name == "配额":
        rows = []
        for h in ctr_hosts:
            extra = h.get("extra_attrs") or {}
            rows.append([
                h.get("raw_system_name", ""),
                h.get("site_name", "") or extra.get("business_center", ""),
                h.get("host_name", ""),
                h.get("area_name", "") or extra.get("security_domain", ""),
                extra.get("total_cpu") or extra.get("per_pod_cpu") or "",
                extra.get("total_memory") or extra.get("per_pod_memory") or "",
                extra.get("pods") or 1,
                h.get("cluster", "") or extra.get("network_name", ""),
                h.get("service_ip", ""),
            ])
        return rows
    if sheet_name == STORAGE_SHEET:
        rows = []
        for s in nfs_storages:
            mounts = s.get("mount_hosts") or []
            rows.append([
                sep.join(m.get("manage_ip", "") for m in mounts if m.get("manage_ip")),
                sep.join(m.get("service_ip", "") for m in mounts if m.get("service_ip")),
                sep.join(m.get("host_name", "") for m in mounts if m.get("host_name")),
                s.get("nfs_direct_name", ""), s.get("nfs_size", ""),
                s.get("nfs_data_size", ""), s.get("local_dir", ""),
            ])
        return rows
    if sheet_name == PVC_SHEET:
        app_sep = ", " if for_pdf else ","
        rows = []
        for s in pvc_storages:
            extra = s.get("extra_attrs") or {}
            mounts = s.get("mount_hosts") or []
            apps = app_sep.join(m.get("host_name", "") for m in mounts if m.get("host_name"))
            rows.append([
                extra.get("business_system", ""),
                extra.get("business_center", ""),
                s.get("nfs_direct_name", ""),
                s.get("nfs_size", ""),
                apps,
            ])
        return rows
    if sheet_name == LB_SHEET:
        rows = []
        for mw in mw_by_type.get(LB_SHEET, []):
            extra = mw.get("extra_attrs") or {}
            rows.append([
                mw.get("raw_system_name", ""),
                mw.get("site_name", ""),
                extra.get("lb_port_num", ""),
                sep.join(str(x) for x in (mw.get("endpoints") or []) if str(x).strip()),
                mw.get("child_system_name", "") or extra.get("application_name", ""),
                extra.get("svc_port", ""),
            ])
        return rows
    if sheet_name == EXTERNAL_SHEET:
        ip_sep = ", " if for_pdf else "\n"
        port_sep = ", " if for_pdf else "|"
        return [
            [
                "",
                ext.get("peer_system_name", ""),
                ip_sep.join(ext.get("peer_ips") or []),
                port_sep.join(ext.get("peer_ports") or []),
            ]
            for ext in externals
        ]
    rows = []
    for mw in mw_by_type.get(sheet_name, []):
        if for_pdf:
            addr = "\n".join(str(x) for x in (mw.get("endpoints") or []) if str(x).strip())
            addr_v6 = "\n".join(str(x) for x in (mw.get("endpoints_v6") or []) if str(x).strip())
        else:
            addr = json.dumps(mw.get("endpoints") or [], ensure_ascii=False)
            addr_v6 = json.dumps(mw.get("endpoints_v6") or [], ensure_ascii=False)
        row_map = {
            "name": mw.get("name", ""), "instanceName": mw.get("name", ""),
            "isXc": mw.get("is_xc", ""), "siteName": mw.get("site_name", ""),
            "areaName": mw.get("area_name", ""), "ownerName": mw.get("owner_name", ""),
            "childSystemName": mw.get("child_system_name", ""),
            "businessSubsystemName": mw.get("child_system_name", ""),
            "subsystemName": mw.get("child_system_name", ""),
            "parentSystemName": mw.get("raw_system_name", ""),
            "businessSystemName": mw.get("raw_system_name", ""),
            "systemName": mw.get("raw_system_name", ""),
            "addressIp": addr, "kafkaAddrsIpv6": addr_v6, "zookeeperAddrsIpv6": addr_v6,
            "architecture": mw.get("architecture", ""), "setmeal": mw.get("setmeal", ""),
            "zookeeperScales": mw.get("setmeal", ""), "cpuArchitecture": mw.get("cpu_arch", ""),
            "tableSpaceSize": mw.get("disk_size_gb", ""), "diskSizes": mw.get("disk_size_gb", ""),
            "zookeeperDataDirSize": mw.get("disk_size_gb", ""),
            "logSpaceSize": mw.get("disk_size_gb", ""),
            "status": mw.get("health_status", ""), "diskType": mw.get("disk_type", ""),
            "mysqlDirType": mw.get("disk_type", ""), "redisDirType": mw.get("disk_type", ""),
            "zookeeperDirType": mw.get("disk_type", ""), "cdcsyncDirType": mw.get("disk_type", ""),
            "createDate": mw.get("gmt_create", ""), "createdate": mw.get("gmt_create", ""),
        }
        rows.append([row_map.get(col, mw.get("version", "") if "version" in col.lower() else "") for col in en_row])
    return rows


def export_system_workbook(
    hosts: list[dict[str, Any]],
    middlewares: list[dict[str, Any]],
    storages: list[dict[str, Any]],
    externals: list[dict[str, Any]] | None = None,
) -> bytes:
    wb = Workbook()
    first = True
    mw_by_type: dict[str, list[dict[str, Any]]] = {}
    for mw in middlewares:
        mw_by_type.setdefault(mw["mw_type"], []).append(mw)

    vm_hosts = [h for h in hosts if (h.get("resource_type") or "vm") != "container"]
    ctr_hosts = [h for h in hosts if (h.get("resource_type") or "vm") == "container"]
    nfs_storages = [s for s in storages if (s.get("storage_type") or "nfs") != "pvc"]
    pvc_storages = [s for s in storages if (s.get("storage_type") or "nfs") == "pvc"]

    for sheet_name, (cn_row, en_row) in SHEET_TEMPLATES.items():
        ws = wb.active if first else wb.create_sheet(title=sheet_name)
        if first:
            ws.title = sheet_name
            first = False
        ws.append(cn_row)
        ws.append(en_row)
        for row in project_sheet_rows(
            sheet_name,
            en_row,
            vm_hosts=vm_hosts,
            ctr_hosts=ctr_hosts,
            mw_by_type=mw_by_type,
            nfs_storages=nfs_storages,
            pvc_storages=pvc_storages,
            externals=externals or [],
            for_pdf=False,
        ):
            ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
