#pragma once

#include "engine.h"

namespace kda::v2 {

struct PdbIdentity {
    std::string guid;
    DWORD age = 0;
    DWORD infoAge = 0;
    DWORD dbiAge = 0;
    bool Known() const { return !guid.empty() && age != 0; }
    std::string Key() const { return Known() ? guid + KeyHex(age) : ""; }
    bool operator==(const PdbIdentity& other) const { return guid == other.guid && age == other.age; }
};

struct CodeView {
    std::string name;
    PdbIdentity identity;
    std::string origin;
};

struct Files {
    CodeView expected;
    fs::path image;
    fs::path pdb;
    PdbIdentity candidate;
    std::string version;
    std::string versionFrom;
    std::optional<ULONG> namedExports;
    bool conflictingImage = false;
};

struct Export {
    DWORD rva = 0;
    bool forwarded = false;
    std::string origin;
};

// 只解析相应模块的 PE32+ 元数据，不将驱动作为代码载入进程。
std::string ImageKey(const Module& item);
std::string GuidKey(const GUID& id);
std::string FileVersion(const VS_FIXEDFILEINFO& info);
PdbIdentity CheckPdb(const fs::path& path);
Files ResolveFiles(const Module& item, IDebugDataSpaces* memory, const std::vector<fs::path>& roots);
Export FindExport(const Module& item, IDebugDataSpaces* memory, const Files& files, const std::string& name);

} // namespace kda::v2
