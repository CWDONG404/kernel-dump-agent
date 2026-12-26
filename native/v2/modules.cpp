#include "image.h"

#include <algorithm>
#include <cstring>

namespace kda::v2 {
namespace {

std::wstring ModuleName(IDebugSymbols5* symbols, ULONG kind, ULONG index, ULONG64 base) {
    std::array<wchar_t, 4096> buffer{};
    ULONG length{};
    if (symbols->GetModuleNameStringWide(kind, index, base, buffer.data(),
            static_cast<ULONG>(buffer.size()), &length) != S_OK || length > buffer.size()) return {};
    buffer.back() = 0;
    return buffer.data();
}

std::string Leaf(const std::wstring& path) {
    return WideToUtf8(path.substr(path.find_last_of(L"/\\") + 1));
}

std::string SymbolName(ULONG type) {
    constexpr const char* names[] = {"none", "coff", "codeview", "pdb", "export", "deferred", "sym", "dia"};
    return type < std::size(names) ? names[type] : "unknown";
}

bool IsPdb(ULONG type) {
    return type == DEBUG_SYMTYPE_PDB || type == DEBUG_SYMTYPE_DIA;
}

fs::path RootFor(const fs::path& path, const std::vector<fs::path>& roots) {
    if (path.empty()) return {};
    for (const auto& root : roots) {
        const auto& prefix = root.native();
        if (path.native().size() > prefix.size() && path.native()[prefix.size()] == L'\\' &&
            !_wcsnicmp(path.c_str(), root.c_str(), prefix.size()) && LocalPath(path, false)) return root;
    }
    return {};
}

void AddVersion(IDebugSymbols5* symbols, const Module& item, Object& data) {
    VS_FIXEDFILEINFO info{};
    ULONG bytes{};
    if (symbols->GetModuleVersionInformationWide(item.index, item.params.Base, L"\\", &info, sizeof(info),
            &bytes) != S_OK || bytes != sizeof(info)) return;
    const auto version = FileVersion(info);
    if (!version.empty()) {
        data.Text("version", version);
        data.Text("versionFrom", "engine");
    }
}

bool Identifier(const std::string& text, bool dotted) {
    if (text.empty() || text.size() > 256 || text.front() == '.' || text.back() == '.' ||
        text.find("..") != text.npos) return false;
    for (unsigned char c : text) {
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              c == '_' || c == '$' || (dotted && c == '.'))) return false;
    }
    return true;
}

} // namespace

void Session::BuildInventory(Result& result) {
    Check(symbols_->GetNumberModules(&loaded_, &unloaded_), "GetNumberModules");
    if (loaded_ > 16384 || unloaded_ > 16384) throw std::runtime_error("样本的模块表超出调查上限。");
    inventory_.resize(loaded_ + unloaded_);
    inventoryComplete_ = loaded_ != 0;
    ULONG unreadable = 0;
    for (ULONG i = 0; i < inventory_.size(); ++i) {
        Module& item = inventory_[i];
        item.index = i;
        item.loaded = i < loaded_;
        if (symbols_->GetModuleParameters(1, nullptr, i, &item.params) == S_OK && ValidModule(item.params)) {
            item.name = Leaf(ModuleName(symbols_.Get(), DEBUG_MODNAME_IMAGE, i, item.params.Base));
            item.moduleName = Leaf(ModuleName(symbols_.Get(), DEBUG_MODNAME_MODULE, i, item.params.Base));
            if (item.name.empty()) item.name = item.moduleName;
            item.valid = !item.name.empty();
        }
        if (!item.valid) {
            if (item.loaded) inventoryComplete_ = false;
            ++unreadable;
        }
    }
    if (!loaded_) result.Partial("没有可用的已加载模块。");
    if (unreadable) result.Partial("有 " + std::to_string(unreadable) + " 个模块条目不可读，请查阅模块页的 missing。");
}

const Module& Session::ById(const Fields& fields) const {
    const auto id = Require(fields, "moduleId");
    if (id.size() < 2 || id[0] != 'm') throw std::runtime_error("请使用模块列表中的标识。");
    auto index = Decimal(id.substr(1), static_cast<ULONG>(inventory_.size()));
    if (index >= inventory_.size() || id != inventory_[index].Id() || !inventory_[index].valid)
        throw std::runtime_error("模块不存在或无法读取。");
    return inventory_[index];
}

const Module* Session::Owner(ULONG64 address, std::string& mapping) const {
    const Module* hit = nullptr;
    for (const auto& item : inventory_) {
        if (!item.valid || !item.loaded || address < item.params.Base || address - item.params.Base >= item.params.Size) continue;
        if (hit) {
            mapping = "ambiguous";
            return nullptr;
        }
        hit = &item;
    }
    mapping = !inventoryComplete_ ? "partial" : hit ? "unique" : "missing";
    return inventoryComplete_ ? hit : nullptr;
}

const Module* Session::Kernel() const {
    const Module* hit = nullptr;
    for (const auto& item : inventory_) {
        if (!item.valid || !item.loaded) continue;
        const auto* name = item.name.c_str();
        if (_stricmp(name, "ntoskrnl.exe") && _stricmp(name, "ntkrnlmp.exe") &&
            _stricmp(name, "ntkrnlpa.exe") && _stricmp(name, "ntkrpamp.exe")) continue;
        if (hit) return nullptr;
        hit = &item;
    }
    return hit;
}

const Module* Session::TypedKernel() {
    const auto* nt = Kernel();
    if (!nt) return nullptr;
    const auto verified = Inspect(*nt);
    if (verified.state != "matched") return nullptr;
    return nt;
}

SymbolReport Session::Inspect(const Module& item) {
    SymbolReport report;
    auto& data = report.data;
    const auto& original = item.params;
    data.Text("id", item.Id());
    data.Number("index", item.index);
    data.Text("name", item.name);
    data.Optional("moduleName", item.moduleName);
    data.Flag("loaded", item.loaded);
    data.Address("base", original.Base);
    data.Address("end", original.Base + original.Size);
    data.Number("size", original.Size);
    data.Number("timestamp", original.TimeDateStamp);
    data.Number("checksum", original.Checksum);
    data.Optional("imageKey", ImageKey(item));

    DEBUG_MODULE_PARAMETERS cur{};
    const bool readable = symbols_->GetModuleParameters(1, nullptr, item.index, &cur) == S_OK &&
        cur.Base == original.Base && cur.Size == original.Size && cur.TimeDateStamp == original.TimeDateStamp;
    report.identityVerified = readable;
    const bool attempted = attempted_.contains(item.index);
    auto finish = [&](const std::string& state, const std::string& reason = "") {
        report.state = state;
        data.Text("symbolState", state);
        data.Text("symbolType", readable ? SymbolName(cur.SymbolType) : "unknown");
        data.Flag("attempted", attempted || (item.loaded && readable && cur.SymbolType != DEBUG_SYMTYPE_DEFERRED &&
                                           cur.SymbolType != DEBUG_SYMTYPE_NONE));
        data.Optional("reason", reason);
        return report;
    };
    if (!item.loaded) return finish("unloaded", "卸载记录仅供参考，不参与当前地址归属。");
    if (!readable) return finish("error", "引擎的模块身份已变化，需重开会话。");

    auto files = ResolveFiles(item, memory_.Get(), roots_);
    const auto& expected = files.expected;
    data.Optional("imagePath", WideToUtf8(files.image.native()));
    data.Optional("version", files.version);
    data.Optional("versionFrom", files.versionFrom);
    if (files.namedExports) data.Number("namedExports", *files.namedExports);
    if (expected.identity.Known()) {
        data.Text("pdbName", expected.name);
        data.Text("pdbGuid", expected.identity.guid);
        data.Number("pdbAge", expected.identity.age);
        data.Text("pdbKey", expected.identity.Key());
        data.Text("expectedFrom", expected.origin);
    }
    if (!files.pdb.empty()) {
        data.Text("candidatePdbPath", WideToUtf8(files.pdb.native()));
        if (files.candidate.Known()) {
            data.Text("candidatePdbGuid", files.candidate.guid);
            data.Number("candidatePdbAge", files.candidate.age);
        }
    }

    // 不用符号查询把 deferred 伪装成已尝试。文件身份和调试器实际装载分别取证。
    if (cur.SymbolType == DEBUG_SYMTYPE_DEFERRED && !attempted)
        return finish("deferred", "引擎延迟加载，尚不能判断匹配状态。");
    if (cur.SymbolType == DEBUG_SYMTYPE_NONE && !attempted)
        return finish("not_attempted", "尚未显式加载。");
    if (files.version.empty()) AddVersion(symbols_.Get(), item, data);
    IMAGEHLP_MODULEW64 info{};
    info.SizeOfStruct = sizeof(info);
    const bool haveInfo = advanced_->GetSymbolInformationWide(DEBUG_SYMINFO_IMAGEHLP_MODULEW64,
        cur.Base, 0, &info, sizeof(info), nullptr, nullptr, 0, nullptr) == S_OK && info.BaseOfImage == cur.Base;
    if (haveInfo) {
        report.types = info.TypeInfo != FALSE;
        data.Flag("hasTypes", report.types);
        data.Flag("hasLines", info.LineNumbers != FALSE);
        data.Flag("hasPublics", info.Publics != FALSE);
        data.Flag("hasGlobals", info.GlobalSymbols != FALSE);
    }
    if (IsPdb(cur.SymbolType)) {
        auto path = ModuleName(symbols_.Get(), DEBUG_MODNAME_SYMBOL_FILE, item.index, cur.Base);
        if (path.empty() && haveInfo) {
            info.LoadedPdbName[std::size(info.LoadedPdbName) - 1] = 0;
            path = info.LoadedPdbName;
        }
        const auto source = RootFor(path, roots_);
        if (source.empty()) return finish("unverified", "引擎未给出当前授权目录内可核验的 PDB 路径。");
        data.Text("pdbPath", WideToUtf8(path));
        data.Text("source", WideToUtf8(source.native()));
        const auto actual = CheckPdb(path);
        if (actual.Known()) {
            data.Text("actualPdbGuid", actual.guid);
            data.Number("actualPdbAge", actual.age);
            data.Number("actualPdbInfoAge", actual.infoAge);
            data.Number("actualPdbDbiAge", actual.dbiAge);
        }
        if ((haveInfo && (info.PdbUnmatched || info.DbgUnmatched)) ||
            (haveInfo && actual.Known() && info.PdbSig70 != GUID{} && GuidKey(info.PdbSig70) != actual.guid) ||
            (haveInfo && actual.Known() && info.PdbAge && info.PdbAge != actual.age) ||
            (actual.Known() && expected.identity.Known() && actual != expected.identity))
            return finish("mismatch", "调试器报告身份冲突，或实际文件 GUID/Age 与 CodeView 不符。");
        if (!expected.identity.Known() || !actual.Known())
            return finish("unverified", "引擎已加载 PDB，但缺少独立的 CodeView 或 PDB 身份证据。");
        if (failed_.contains(item.index)) return finish("error", "本次强制重载失败，不沿用旧状态。");
        return finish("matched");
    }
    if (files.candidate.Known() && files.candidate != expected.identity)
        return finish("mismatch", "本机候选 PDB 的 GUID 或 Age 与 CodeView 不一致，未用作匹配符号。");
    if (files.conflictingImage && files.image.empty())
        return finish("mismatch", "同名本机映像的 CodeView 与转储冲突，已拒绝。");
    if (cur.SymbolType == DEBUG_SYMTYPE_EXPORT)
        return finish("exports", files.pdb.empty() ? "只有导出符号，无法核验内部类型。" :
            "仅加载导出符号。候选 PDB 未被采用，请检查文件、运行库与 DIA 可用性。");
    if (!files.image.empty() && _stricmp(Leaf(files.image.native()).c_str(), item.name.c_str()))
        return finish("error", "已核验本机 PE 别名，但调试器需要与转储记录同名的映像，请补充 " + item.name + "。");
    if (!files.pdb.empty())
        return finish("error", "已找到本机候选 PDB，但引擎没有加载。请检查 PDB、调试器与 DIA 运行库。");
    if (cur.SymbolType == DEBUG_SYMTYPE_NONE || cur.SymbolType == DEBUG_SYMTYPE_DEFERRED) {
        if (!expected.identity.Known())
            return finish("no_identity", "缺少 CodeView 身份，请添加含同构建映像与 PDB 的目录以核实目标。");
        return finish("not_found", "已取得预期 PDB 身份，但指定目录没有可用的匹配符号。");
    }
    return finish("unverified", "引擎使用其他符号格式，无法核验 PDB。");
}

void Session::Modules(const Fields& fields, Result& result) {
    Validate(fields, {"moduleId", "offset", "limit"});
    ULONG total = static_cast<ULONG>(inventory_.size());
    ULONG offset = Value(fields, "offset", 0, total);
    ULONG end = std::min(total, offset + Value(fields, "limit", 256, 1024, 1));
    const Module* selected = nullptr;
    if (fields.contains("moduleId")) {
        if (fields.contains("limit") || fields.contains("offset")) throw std::runtime_error("单模块查询不支持分页。");
        selected = &ById(fields);
        total = end = 1;
    }
    std::vector<std::string> modules, missing;
    for (auto i = offset; i < end; ++i) {
        const Module& item = selected ? *selected : inventory_[i];
        if (!item.valid) missing.push_back(std::to_string(item.index));
        else {
            auto report = Inspect(item);
            // 模块清单覆盖与各自 PDB 状态是两项检查。DIA 缺失等符号错误不抹去完整的映像清单。
            if (item.loaded && !report.identityVerified) result.Partial(item.Id() + " 的模块身份无法复核。");
            else if (selected && report.state == "error") result.Partial(item.Id() + " 的符号信息无法完全核验。");
            modules.push_back(report.data.Json());
        }
    }
    if (!missing.empty()) result.Partial("本页有不可读模块，详见 missing。");
    result.data.Page(total, offset, end);
    result.data.Number("loaded", loaded_);
    result.data.Number("unloaded", unloaded_);
    result.data.Raw("modules", Array(modules));
    result.data.Raw("missing", Array(missing));
}

void Session::Reload(const Fields& fields, Result& result) {
    Validate(fields, {"moduleId", "symbolPath"});
    auto& item = ById(fields);
    if (!item.loaded || !SafeFile(item.name)) throw std::runtime_error("不能重载此模块。");
    for (const auto& other : inventory_)
        if (other.index != item.index && other.valid && other.loaded && !_stricmp(other.name.c_str(), item.name.c_str()))
            throw std::runtime_error("存在同名加载模块，按名称重载可能无法唯一定位。");
    if (fields.contains("symbolPath")) Configure(fields.at("symbolPath"));
    auto files = ResolveFiles(item, memory_.Get(), roots_);
    std::vector<fs::path> search;
    std::wstring path;
    auto add = [&](const fs::path& dir) {
        for (const auto& existing : search) if (!_wcsicmp(existing.c_str(), dir.c_str())) return;
        if (!path.empty()) path += L";";
        path += dir.wstring();
        search.push_back(dir);
    };
    if (!files.pdb.empty() && files.candidate == files.expected.identity) add(files.pdb.parent_path());
    if (!files.image.empty()) add(files.image.parent_path());
    for (const auto& dir : roots_) add(dir);
    const auto image = files.image.empty() ? std::wstring{} : files.image.parent_path().wstring();
    HRESULT status{};
    try {
        SetPaths(path, image);
        Check(symbols_->AddSymbolOptions(SYMOPT_DEBUG), "AddSymbolOptions");
        // ReloadWide 接受 .reload 参数。这里只能用本会话已枚举、逐字符检查的单个基名。
        const auto target = L"/f " + Utf8ToWide(Kernel() == &item ? "nt" : item.name);
        status = symbols_->ReloadWide(target.c_str());
        Check(symbols_->RemoveSymbolOptions(SYMOPT_DEBUG), "RemoveSymbolOptions");
        SetPaths(configuredPath_, {});
    } catch (...) {
        dirty_ = true;
        throw;
    }
    attempted_.insert(item.index);
    if (status != S_OK) {
        failed_.insert(item.index);
        result.Partial("强制重载返回 " + HResultText(status) + "。");
    } else failed_.erase(item.index);
    // 调试器内存对象可随符号改变。旧 ID 不复用，避免跨符号纪元误指向其他线程。
    threadIds_.clear();
    threads_.clear();
    threadsScanned_ = false;
    auto report = Inspect(item);
    result.data.Raw("module", report.data.Json());
    result.data.Text("symbolPath", WideToUtf8(configuredPath_));
    if (report.state != "matched") result.Partial("本次未取得可独立核验的已加载 PDB，详见模块状态和原始输出。");
}

void Session::Lookup(const Fields& fields, Result& result) {
    Validate(fields, {"moduleId", "kind", "name", "field"});
    const auto& item = ById(fields);
    auto kind = Require(fields, "kind");
    auto name = Require(fields, "name");
    if (!item.loaded || !Identifier(name, false) || ((kind == "field") != fields.contains("field")))
        throw std::runtime_error("仅支持已加载模块的单个名称，字段需单独指定。");
    auto& data = result.data;
    data.Text("moduleId", item.Id());
    data.Text("kind", kind);
    data.Text("name", name);
    auto base = item.params.Base;
    if (kind == "export") {
        auto files = ResolveFiles(item, memory_.Get(), roots_);
        auto entry = FindExport(item, memory_.Get(), files, name);
        data.Text("from", entry.origin);
        data.Flag("forwarded", entry.forwarded);
        data.Address("rva", entry.rva);
        if (!entry.forwarded) data.Address("address", base + entry.rva);
        return;
    }
    if (kind != "symbol" && kind != "type" && kind != "field") throw std::runtime_error("未知查询类型。");
    auto report = Inspect(item);
    if (report.state != "matched" && !(report.state == "exports" && kind == "symbol"))
        throw std::runtime_error("缺少可核验符号，请先重载目标模块。");
    data.Text("from", "engine");
    if (kind == "symbol") {
        if (!Identifier(item.moduleName, false)) throw std::runtime_error("当前模块无法安全限定符号名称。");
        const auto text = Utf8ToWide(item.moduleName + "!" + name);
        ULONG64 address{};
        Check(symbols_->GetOffsetByNameWide(text.c_str(), &address), "GetOffsetByNameWide");
        std::string mapping;
        if (Owner(address, mapping) != &item) throw std::runtime_error("符号地址未唯一落入目标模块。");
        data.Address("address", address);
        data.Address("rva", address - base);
    } else {
        ULONG id{}, size{};
        Check(symbols_->GetTypeId(base, name.c_str(), &id), "GetTypeId");
        Check(symbols_->GetTypeSize(base, id, &size), "GetTypeSize");
        if (kind == "field") {
            auto field = Require(fields, "field");
            if (!Identifier(field, true)) throw std::runtime_error("只接受点号分隔的字段名称。");
            ULONG type{}, offset{}, bytes{};
            Check(symbols_->GetFieldTypeAndOffset(base, id, field.c_str(), &type, &offset), "GetFieldTypeAndOffset");
            Check(symbols_->GetTypeSize(base, type, &bytes), "GetTypeSize");
            if (offset > size || bytes > size - offset) throw std::runtime_error("字段超出类型长度。");
            data.Text("field", field);
            data.Number("offset", offset);
            data.Number("size", bytes);
        } else data.Number("size", size);
    }
}

} // namespace kda::v2
