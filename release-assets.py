"""Validate a release request and attach its checked tarball without replacing assets."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

from release import API, PLUGIN_ID, REPOSITORY, ROOT, release_version, run


def get_release(root, tag):
    result = subprocess.run(
        ["gh", "api", "--hostname", "github.com", f"{API}/releases/tags/{tag}"],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode == 0:
        return json.loads(result.stdout)
    if "HTTP 404" in result.stderr:
        return None
    raise RuntimeError(
        "Cannot read GitHub release; no release was changed: " + result.stderr.strip()
    )


def check(root, tag):
    release_version(root, tag)
    existing = get_release(root, tag)
    if existing and existing.get("prerelease"):
        raise ValueError(
            "This tag belongs to a GitHub prerelease; it must not publish to npm latest"
        )
    return existing


def publish(root, tag, artifact):
    existing = check(root, tag)
    version = release_version(root, tag)
    artifact = artifact.absolute()
    if artifact.name != f"sloppy-plugins-{PLUGIN_ID}-{version}.tgz":
        raise ValueError("Tarball filename does not match the release")
    with tarfile.open(artifact, "r:gz") as archive:
        package_stream = archive.extractfile("package/package.json")
        manifest_stream = archive.extractfile("package/plugin.json")
        if package_stream is None or manifest_stream is None:
            raise ValueError("Tarball must contain package.json and plugin.json")
        with package_stream, manifest_stream:
            package, manifest = json.load(package_stream), json.load(manifest_stream)
    if (
        package.get("name") != f"@sloppy-plugins/{PLUGIN_ID}"
        or package.get("version") != version
        or manifest.get("plugin", {}).get("id") != PLUGIN_ID
        or manifest["plugin"].get("version") != version
    ):
        raise ValueError("Tarball manifests do not match the release")
    digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
    if existing is None:
        run(
            [
                "gh",
                "release",
                "create",
                tag,
                "--repo",
                REPOSITORY,
                "--verify-tag",
                "--draft",
                "--title",
                tag,
                "--generate-notes",
            ],
            root,
            "Cannot create the release draft",
        )
        existing = {"draft": True, "assets": []}
    matches = [a for a in existing.get("assets", []) if a.get("name") == artifact.name]
    if len(matches) > 1:
        raise ValueError("The release contains duplicate asset names")
    if matches:
        published_digest = matches[0].get("digest")
        if not published_digest:
            with tempfile.TemporaryDirectory(
                prefix="sloppy-release-asset-"
            ) as temporary:
                run(
                    [
                        "gh",
                        "release",
                        "download",
                        tag,
                        "--repo",
                        REPOSITORY,
                        "--pattern",
                        artifact.name,
                        "--dir",
                        temporary,
                    ],
                    root,
                    "Cannot verify the existing release asset",
                )
                published_digest = (
                    "sha256:"
                    + hashlib.sha256(
                        (Path(temporary) / artifact.name).read_bytes()
                    ).hexdigest()
                )
        if published_digest != "sha256:" + digest:
            raise ValueError(
                "The existing GitHub asset has different contents; released files are immutable"
            )
        print(
            f"{artifact.name}: identical GitHub asset already exists; skipping upload."
        )
    else:
        run(
            ["gh", "release", "upload", tag, artifact, "--repo", REPOSITORY],
            root,
            "Cannot attach the checked tarball",
        )
    if existing.get("draft"):
        run(
            ["gh", "release", "edit", tag, "--repo", REPOSITORY, "--draft=false"],
            root,
            "Cannot publish the release draft",
        )
    print(f"Release ready: https://{REPOSITORY}/releases/tag/{tag}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=["check", "publish"])
    parser.add_argument("tag")
    parser.add_argument("artifact", nargs="?", type=Path)
    args = parser.parse_args()
    try:
        if args.operation == "check":
            check(ROOT, args.tag)
        else:
            if args.artifact is None:
                raise ValueError("The checked tarball path is required")
            publish(ROOT, args.tag, args.artifact)
    except (OSError, ValueError, RuntimeError, KeyError, tarfile.TarError) as error:
        print(f"Release assets: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
