#pragma once

#include "protocol.h"
#include <dbghelp.h>
#include <wrl/client.h>

#include <array>
#include <filesystem>
#include <mutex>
#include <optional>
#include <set>
#include <unordered_map>

namespace kda::v2 {
using Microsoft::WRL::ComPtr;
namespace fs = std::filesystem;

inline bool KernelAddress(ULONG64 address) {
    return address >= 0xffff800000000000ULL && address != DEBUG_INVALID_OFFSET;
}
inline bool KernelObject(ULONG64 address) {
    return KernelAddress(address) && address % sizeof(ULONG64) == 0;
}
inline bool ValidModule(const DEBUG_MODULE_PARAMETERS& m) {
    return m.Base && m.Base != DEBUG_INVALID_OFFSET && m.Size && m.Base <= ~0ULL - m.Size;
}
inline void Check(HRESULT result, const char* label) {
    if (result != S_OK) throw std::runtime_error(std::string(label) + " " + HResultText(result));
}

bool LocalPath(const fs::path& path, bool directory);
bool SafeFile(const std::string& name);

class Capture final : public IDebugOutputCallbacksWide {
    volatile LONG references_ = 1;
    std::mutex mutex_;
    std::wstring buffer_;
    std::size_t received_ = 0;
    ~Capture() = default;
public:
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** out) override;
    ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&references_); }
    ULONG STDMETHODCALLTYPE Release() override;
    HRESULT STDMETHODCALLTYPE Output(ULONG, PCWSTR text) override;
    void Finish(Result& result);
};

struct Module {
    ULONG index = 0;
    bool valid = false;
    bool loaded = false;
    std::string name;
    std::string moduleName;
    DEBUG_MODULE_PARAMETERS params{};
    std::string Id() const { return "m" + std::to_string(index); }
};

struct SymbolReport {
    Object data;
    std::string state;
    bool identityVerified = false;
    bool types = false;
};

struct ThreadRecord {
    ULONG64 address{};
    ULONG64 process{};
    bool current = false;
    std::string id;
    Object data;
};

// DbgEng 客户端、符号和线程上下文只在协议主线程访问。超时由父层及独立看门狗处理。
class Session {
    ComPtr<Capture> output_;
    ComPtr<IDebugClient7> client_;
    ComPtr<IDebugControl7> control_;
    ComPtr<IDebugSymbols5> symbols_;
    ComPtr<IDebugDataSpaces> memory_;
    ComPtr<IDebugSystemObjects4> system_;
    ComPtr<IDebugAdvanced3> advanced_;
    ComPtr<IDebugRegisters2> registers_;
    HANDLE dump_ = INVALID_HANDLE_VALUE;
    bool opened_ = false;
    bool dirty_ = false;
    ULONG code_ = 0;
    ULONG64 headerProcessHead_ = 0;
    std::array<ULONG64, 4> args_{};
    ULONG loaded_ = 0;
    ULONG unloaded_ = 0;
    std::vector<Module> inventory_;
    bool inventoryComplete_ = false;
    std::vector<fs::path> roots_;
    std::wstring configuredPath_;
    std::wstring disabledPath_;
    std::set<ULONG> attempted_;
    std::set<ULONG> failed_;
    std::vector<ThreadRecord> threads_;
    std::unordered_map<ULONG64, std::size_t> threadIds_;
    ULONG nextThreadId_ = 0;
    bool threadsScanned_ = false;
    bool threadsComplete_ = false;
    bool processListRead_ = false;
    std::string processHeadSource_;
    std::string threadLimit_;

    void Open(const Fields& fields, Result& result);
    void Close();
    void Configure(const std::string& path);
    void SetPaths(const std::wstring& symbols, const std::wstring& images);
    void BuildInventory(Result& result);
    const Module& ById(const Fields& fields) const;
    const Module* Owner(ULONG64 address, std::string& mapping) const;
    const Module* Kernel() const;
    const Module* TypedKernel();
    SymbolReport Inspect(const Module& item);
    void Modules(const Fields& fields, Result& result);
    void Reload(const Fields& fields, Result& result);
    void Lookup(const Fields& fields, Result& result);
    bool Location(Object& target, ULONG64 ip, std::unordered_map<ULONG, std::string>* states = nullptr);
    bool SavedContext(CONTEXT& context);
    void Fault(Result& result, bool detailed);
    void Stack(const Fields& fields, Result& result);
    void Threads(const Fields& fields, Result& result);
    void ScanThreads();
    struct ThreadLayout;
    std::string AddThread(ULONG64 address, ULONG64 process, ULONG64 nt, bool current);
    std::string AddThread(ULONG64 address, ULONG64 process, const ThreadLayout& fields, bool current,
                          std::optional<ULONG64> expectedPid = std::nullopt, bool allowUntypedCurrent = false);
    void Power(Result& result, bool detailed);
public:
    Session() = default;
    Session(const Session&) = delete;
    Session& operator=(const Session&) = delete;
    ~Session() { Close(); }
    bool Finished() const { return dirty_; }
    void Dispatch(const std::string& op, const Fields& fields, Result& result);
    void FinishOutput(Result& result) { if (output_) output_->Finish(result); }
};

} // namespace kda::v2
