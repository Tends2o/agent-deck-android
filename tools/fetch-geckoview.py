#!/usr/bin/env python3
"""
Resolves, downloads (with SHA-1 verification), caches, and stages Mozilla GeckoView
(arm64-v8a) and its transitive Maven dependencies for Agent Deck's Gradle-free APK build.
"""
import argparse
import hashlib
import io
import json
import os
import re
import shutil
import sys
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

ANDROID_NS = "http://schemas.android.com/apk/res/android"
TOOLS_NS = "http://schemas.android.com/tools"
A_NAME = f"{{{ANDROID_NS}}}name"
A_GL = f"{{{ANDROID_NS}}}glEsVersion"

REPOS = [
    "https://maven.mozilla.org/maven2",
    "https://dl.google.com/dl/android/maven2",
    "https://repo1.maven.org/maven2",
]


def parse_ver(v: str):
    v = v.strip().strip("[]()")
    if "," in v:
        v = v.split(",")[0].strip()
    return [(0, int(p)) if p.isdigit() else (1, p) for p in re.split(r"[.-]", v)]


def fetch_cached(cache_maven: str, rel_path: str):
    local = os.path.join(cache_maven, rel_path)
    if os.path.exists(local):
        return local
    for repo in REPOS:
        url = f"{repo}/{rel_path}"
        try:
            data = urllib.request.urlopen(url, timeout=180).read()
            try:
                sha_exp = (
                    urllib.request.urlopen(url + ".sha1", timeout=20)
                    .read()
                    .decode("utf-8")
                    .strip()
                    .split()[0]
                )
                sha_got = hashlib.sha1(data).hexdigest()
                if sha_got != sha_exp:
                    raise RuntimeError(f"SHA-1 mismatch for {url}: {sha_got} != {sha_exp}")
            except urllib.error.HTTPError:
                pass
            os.makedirs(os.path.dirname(local), exist_ok=True)
            tmp = local + f".tmp.{os.getpid()}"
            with open(tmp, "wb") as f:
                f.write(data)
            os.replace(tmp, local)
            return local
        except urllib.error.HTTPError as e:
            if e.code == 404:
                continue
            raise
    return None


def pick_variant(mod: dict):
    variants = mod.get("variants", [])

    def score(v):
        name = v.get("name", "").lower()
        attrs = v.get("attributes", {})
        usage = attrs.get("org.gradle.usage", "")
        if usage not in ("java-runtime", "android-runtime", ""):
            return -100
        if any(bad in name for bad in ("sources", "javadoc", "test", "api")):
            return -100
        s = 0
        if "runtime" in usage or "runtime" in name:
            s += 20
        if "android" in name or attrs.get("org.jetbrains.kotlin.platform.type") == "androidJvm":
            s += 30
        if "release" in name:
            s += 15
        if "jvm" in name or attrs.get("org.jetbrains.kotlin.platform.type") == "jvm":
            s += 10
        if v.get("files") or v.get("available-at"):
            s += 5
        return s

    best = max(variants, key=score, default=None)
    return best if (best and score(best) > 0) else None


def resolve_graph(cache_dir: str, gv_version: str):
    cache_maven = os.path.join(cache_dir, "maven")
    os.makedirs(cache_maven, exist_ok=True)
    index_path = os.path.join(cache_dir, f"resolved-geckoview-{gv_version}.json")
    if os.path.exists(index_path):
        try:
            entries = json.load(open(index_path, "r", encoding="utf-8"))
            if entries and all(os.path.exists(os.path.join(cache_maven, e["rel"])) for e in entries):
                return [(e["g"], e["a"], e["v"], os.path.join(cache_maven, e["rel"])) for e in entries]
        except Exception:
            pass

    selected = {}
    artifacts = {}
    queue = [("org.mozilla.geckoview", "geckoview-arm64-v8a", gv_version)]
    processed = set()

    while queue:
        g, a, v = queue.pop(0)
        v = v.strip().strip("[]()")
        if "," in v:
            v = v.split(",")[0].strip()
        if (g, a) in selected and parse_ver(v) <= parse_ver(selected[(g, a)]):
            continue
        selected[(g, a)] = v
        if (g, a, v) in processed:
            continue
        processed.add((g, a, v))
        gp = g.replace(".", "/")

        mod_file = fetch_cached(cache_maven, f"{gp}/{a}/{v}/{a}-{v}.module")
        if mod_file:
            mod = json.load(open(mod_file, "r", encoding="utf-8"))
            var = pick_variant(mod)
            if var:
                avail = var.get("available-at")
                if avail:
                    queue.append((avail["group"], avail["module"], avail["version"]))
                    artifacts[(g, a, v)] = None
                    continue
                chosen_rel = None
                for f in var.get("files", []):
                    if f["name"].endswith((".aar", ".jar")):
                        rel = f"{gp}/{a}/{v}/{f['url']}"
                        if fetch_cached(cache_maven, rel):
                            chosen_rel = rel
                            break
                artifacts[(g, a, v)] = chosen_rel
                for d in var.get("dependencies", []):
                    dg, da = d["group"], d["module"]
                    vo = d.get("version", {})
                    dv = vo.get("requires") or vo.get("strictly") or vo.get("prefers") or ""
                    if dv:
                        queue.append((dg, da, dv))
                continue

        pom_file = fetch_cached(cache_maven, f"{gp}/{a}/{v}/{a}-{v}.pom")
        if not pom_file:
            raise RuntimeError(f"Maven POM not found for {g}:{a}:{v}")
        pom_text = open(pom_file, "r", encoding="utf-8").read()
        pom_clean = re.sub(r'\sxmlns="[^"]+"', "", pom_text, count=1)
        root = ET.fromstring(pom_clean)
        pkg = (root.findtext("packaging") or "jar").strip()
        ext = "aar" if pkg == "aar" else ("jar" if pkg in ("jar", "bundle") else None)
        if ext:
            rel = f"{gp}/{a}/{v}/{a}-{v}.{ext}"
            artifacts[(g, a, v)] = rel if fetch_cached(cache_maven, rel) else None
        else:
            artifacts[(g, a, v)] = None

        props = {"project.version": v, "project.groupId": g}
        pe = root.find("properties")
        if pe is not None:
            for ch in pe:
                props[ch.tag] = (ch.text or "").strip()

        def sub(s):
            if not s:
                return ""
            for k, val in props.items():
                s = s.replace("${" + k + "}", val)
            return s.strip()

        de = root.find("dependencies")
        if de is not None:
            for d in de.findall("dependency"):
                scope = sub(d.findtext("scope") or "compile")
                opt = sub(d.findtext("optional") or "false")
                if scope in ("test", "provided", "system") or opt == "true":
                    continue
                dg = sub(d.findtext("groupId"))
                da = sub(d.findtext("artifactId"))
                dv = sub(d.findtext("version"))
                if dv:
                    queue.append((dg, da, dv))

    entries = []
    out = []
    for (g, a), v in sorted(selected.items()):
        rel = artifacts.get((g, a, v))
        if rel:
            entries.append({"g": g, "a": a, "v": v, "rel": rel})
            out.append((g, a, v, os.path.join(cache_maven, rel)))

    tmp = index_path + f".tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(entries, f, indent=2)
    os.replace(tmp, index_path)
    return out


def strip_tools_and_sub_appid(elem: ET.Element, app_id: str):
    for k in list(elem.attrib.keys()):
        if k.startswith(f"{{{TOOLS_NS}}}"):
            del elem.attrib[k]
        else:
            val = elem.attrib[k]
            if "${applicationId}" in val:
                elem.attrib[k] = val.replace("${applicationId}", app_id)
    for ch in list(elem):
        strip_tools_and_sub_appid(ch, app_id)


def clone_clean(elem: ET.Element, app_id: str) -> ET.Element:
    copy = ET.fromstring(ET.tostring(elem, encoding="utf-8"))
    strip_tools_and_sub_appid(copy, app_id)
    return copy


def merge_manifests(main_manifest_path: str, lib_manifests: list, app_id: str):
    ET.register_namespace("android", ANDROID_NS)
    tree = ET.parse(main_manifest_path)
    root = tree.getroot()
    strip_tools_and_sub_appid(root, app_id)

    app_el = root.find("application")
    if app_el is None:
        raise RuntimeError("Main AndroidManifest.xml missing <application>")

    # Ensure native libraries (.so) are extracted cleanly at install time (targetSdk=28)
    app_el.set(f"{{{ANDROID_NS}}}extractNativeLibs", "true")

    seen_perms = {el.attrib.get(A_NAME) for el in root.findall("permission")}
    seen_uses_perms = {el.attrib.get(A_NAME) for el in root.findall("uses-permission")}
    seen_features = {
        (el.attrib.get(A_NAME), el.attrib.get(A_GL)) for el in root.findall("uses-feature")
    }
    queries_el = root.find("queries")

    # Existing application children indexed by (tag, android:name)
    app_children = {}
    for ch in list(app_el):
        nm = ch.attrib.get(A_NAME)
        if nm:
            app_children[(ch.tag, nm)] = ch

    app_insert_idx = list(root).index(app_el)

    for lib_pkg, m_bytes in lib_manifests:
        m_root = ET.fromstring(m_bytes)

        for el in m_root.findall("permission"):
            c = clone_clean(el, app_id)
            nm = c.attrib.get(A_NAME)
            if nm and nm not in seen_perms:
                seen_perms.add(nm)
                root.insert(app_insert_idx, c)
                app_insert_idx += 1

        for el in m_root.findall("uses-permission"):
            c = clone_clean(el, app_id)
            nm = c.attrib.get(A_NAME)
            if nm and nm not in seen_uses_perms:
                seen_uses_perms.add(nm)
                root.insert(app_insert_idx, c)
                app_insert_idx += 1

        for el in m_root.findall("uses-feature"):
            c = clone_clean(el, app_id)
            key = (c.attrib.get(A_NAME), c.attrib.get(A_GL))
            if key not in seen_features:
                seen_features.add(key)
                root.insert(app_insert_idx, c)
                app_insert_idx += 1

        for q in m_root.findall("queries"):
            cq = clone_clean(q, app_id)
            if queries_el is None:
                queries_el = ET.Element("queries")
                root.insert(app_insert_idx, queries_el)
                app_insert_idx += 1
            for qch in list(cq):
                queries_el.append(qch)

        lib_app = m_root.find("application")
        if lib_app is None:
            continue

        for attr in (
            f"{{{ANDROID_NS}}}appComponentFactory",
            f"{{{ANDROID_NS}}}zygotePreloadName",
        ):
            if attr in lib_app.attrib and attr not in app_el.attrib:
                app_el.set(attr, lib_app.attrib[attr].replace("${applicationId}", app_id))

        for ch in list(lib_app):
            c = clone_clean(ch, app_id)
            nm = c.attrib.get(A_NAME)
            if nm and nm.startswith(".") and lib_pkg:
                nm = lib_pkg + nm
                c.set(A_NAME, nm)
            key = (c.tag, nm)
            if key in app_children:
                if c.tag == "provider":
                    existing = app_children[key]
                    existing_meta = {
                        m.attrib.get(A_NAME) for m in existing.findall("meta-data")
                    }
                    for m in c.findall("meta-data"):
                        mn = m.attrib.get(A_NAME)
                        if mn and mn not in existing_meta:
                            existing.append(m)
                            existing_meta.add(mn)
                continue
            app_el.append(c)
            if nm:
                app_children[key] = c

    ET.indent(tree, space="    ")
    tree.write(main_manifest_path, encoding="utf-8", xml_declaration=True)


def jar_has_classes(jar_bytes_or_path) -> bool:
    with zipfile.ZipFile(jar_bytes_or_path) as z:
        return any(
            n.endswith(".class") and not n.endswith("module-info.class")
            for n in z.namelist()
        )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True)
    ap.add_argument("--cache", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--app-id", required=True)
    ap.add_argument("--manifest", required=True)
    args = ap.parse_args()

    resolved = resolve_graph(args.cache, args.version)

    jars_dir = os.path.join(args.out, "jars")
    res_root = os.path.join(args.out, "res")
    assets_dir = os.path.join(args.out, "assets")
    jni_dir = os.path.join(args.out, "jni")
    for d in (jars_dir, res_root, assets_dir, jni_dir):
        os.makedirs(d, exist_ok=True)

    jar_paths = []
    res_entries = []  # (dir, pkg)
    extra_pkgs = []
    lib_manifests = []

    idx = 0
    for g, a, v, fpath in resolved:
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", f"{g}_{a}_{v}")
        if fpath.endswith(".jar"):
            if jar_has_classes(fpath):
                dst = os.path.join(jars_dir, f"{idx:03d}-{safe}.jar")
                shutil.copyfile(fpath, dst)
                jar_paths.append(dst)
                idx += 1
        elif fpath.endswith(".aar"):
            with zipfile.ZipFile(fpath) as z:
                names = z.namelist()
                pkg = ""
                if "AndroidManifest.xml" in names:
                    m_bytes = z.read("AndroidManifest.xml")
                    pkg = ET.fromstring(m_bytes).attrib.get("package", "")
                    lib_manifests.append((pkg, m_bytes))

                # Extract classes.jar and libs/*.jar
                for jn in names:
                    if jn == "classes.jar" or (jn.startswith("libs/") and jn.endswith(".jar")):
                        jbytes = z.read(jn)
                        if jar_has_classes(io.BytesIO(jbytes)):
                            subname = os.path.basename(jn)
                            dst = os.path.join(jars_dir, f"{idx:03d}-{safe}-{subname}")
                            with open(dst, "wb") as out_f:
                                out_f.write(jbytes)
                            jar_paths.append(dst)
                            idx += 1

                # Extract res/
                res_files = [n for n in names if n.startswith("res/") and not n.endswith("/")]
                if res_files:
                    rdir = os.path.join(res_root, f"{idx:03d}-{safe}")
                    for rn in res_files:
                        rel = rn[len("res/") :]
                        dst = os.path.join(rdir, rel)
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        with open(dst, "wb") as out_f:
                            out_f.write(z.read(rn))
                    res_entries.append((rdir, pkg))
                    if pkg and pkg not in extra_pkgs:
                        extra_pkgs.append(pkg)

                # Extract assets/
                for an in names:
                    if an.startswith("assets/") and not an.endswith("/"):
                        rel = an[len("assets/") :]
                        dst = os.path.join(assets_dir, rel)
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        with open(dst, "wb") as out_f:
                            out_f.write(z.read(an))

                # Extract jni/arm64-v8a/*.so
                for jnin in names:
                    if jnin.startswith("jni/arm64-v8a/") and not jnin.endswith("/"):
                        rel = jnin[len("jni/") :]
                        dst = os.path.join(jni_dir, rel)
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        with open(dst, "wb") as out_f:
                            out_f.write(z.read(jnin))

    merge_manifests(args.manifest, lib_manifests, args.app_id)

    with open(os.path.join(args.out, "classpath.txt"), "w", encoding="utf-8") as f:
        f.write(":".join(jar_paths))
    with open(os.path.join(args.out, "d8-jars.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(jar_paths) + ("\n" if jar_paths else ""))
    with open(os.path.join(args.out, "res-dirs.txt"), "w", encoding="utf-8") as f:
        for rdir, pkg in res_entries:
            f.write(f"{rdir}\t{pkg}\n")
    with open(os.path.join(args.out, "extra-packages.txt"), "w", encoding="utf-8") as f:
        f.write(":".join(extra_pkgs))

    so_count = sum(
        1 for _, _, fs in os.walk(jni_dir) for fn in fs if fn.endswith(".so")
    )
    print(
        f"GeckoView {args.version}: {len(jar_paths)} JARs, {len(res_entries)} res dirs, "
        f"{len(extra_pkgs)} extra packages, {so_count} arm64 .so libs staged"
    )


if __name__ == "__main__":
    main()
