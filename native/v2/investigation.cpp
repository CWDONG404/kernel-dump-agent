#include "engine.h"

#include <algorithm>
#include <cctype>
#include <cstddef>
#include <cstring>

namespace kda::v2 {
namespace {

constexpr ULONG kMaxThreads = 16384;
constexpr ULONG kMaxProcesses = 4096;
struct Links { ULONG64 next, previous; };

bool IsException(ULONG code) {
    return code == 0x7e || code == 0x1000007e || code == 0x3b;
}

// x64 的 NTSTATUS 槽可能是零扩展或符号扩展。未知高位不能静默截断。
bool StatusEncoding(ULONG64 value) {
    const auto high = value >> 32;
    return high == 0 || (high == 0xffffffffULL && (value & 0x80000000ULL));
}

bool InPagePrefix(IDebugDataSpaces* memory, ULONG64 address, EXCEPTION_RECORD64& record) {
    // 初查只读到 ExceptionInformation[1]，即操作和目标。即使声明了三个参数，
    // 第三个槽也可能跨页缺失，只有追加核验才会读取它和完整记录。
    std::array<BYTE, offsetof(EXCEPTION_RECORD64, ExceptionInformation) + 2 * sizeof(ULONG64)> prefix{};
    if (!ReadRecord(memory, address, prefix)) return false;
    std::memcpy(&record, prefix.data(), prefix.size());
    return true;
}

void InPageError(Result& result, ULONG64 raw) {
    const auto status = static_cast<ULONG>(raw);
    if (!StatusEncoding(raw) || (status >> 30) != 3) {
        result.data.Text("inPageStatus", "invalid_status");
        result.Partial("页面调入记录的第三参数不是可核验的 32 位 NTSTATUS 错误，未解释下层原因。");
        return;
    }
    const char* category = "other";
    switch (status) {
    case 0xc00000b5: category = "timeout"; break;
    case 0xc0000185: category = "device_error"; break;
    case 0xc000009d:
    case 0xc000000e: category = "device_missing"; break;
    case 0xc000009a: category = "resources"; break;
    }
    result.data.Text("inPageStatus", "verified");
    result.data.Text("ioStatus", Hex(status, 8));
    result.data.Text("ioCategory", category);
}

std::string Mnemonic(IDebugDataSpaces* memory, IDebugControl7* control, ULONG64 ip) {
    // 只使用真实转储页。此 API 的文本含操作数，本动作仅保留经核验的助记符。
    BYTE bytes[15]{};
    ULONG count{};
    if (!KernelAddress(ip) || memory->ReadVirtual(ip, bytes, sizeof(bytes), &count) != S_OK || !count) return {};
    wchar_t line[512]{};
    ULONG64 end{};
    if (control->DisassembleWide(ip, 0, line, 512, nullptr, &end) != S_OK || end <= ip || end - ip > count) return {};
    std::istringstream rendered(WideToUtf8(line));
    std::string address, encoded, name;
    if (!(rendered >> address >> encoded >> name) || name.size() > 18 ||
        !std::isalpha(static_cast<unsigned char>(name[0])) ||
        !std::all_of(encoded.begin(), encoded.end(), [](char c) { return HexDigit(c) >= 0; }) ||
        !std::all_of(name.begin(), name.end(), [](unsigned char c) { return std::isalnum(c); })) return {};
    return name;
}

// 每次扫描只向已核验的目标 PDB 查询一次字段偏移与大小，不为每个线程重新解析类型。
// 仍逐字段读内存，避免某一页缺失时丢掉其他页可用的状态；没有跨符号代缓存。
template<class T>
struct Field {
    std::optional<ULONG> offset;
    Field(const KernelType& type, const char* name) {
        ULONG id{}, size{}, pos{};
        if (type.size && type.symbols->GetFieldTypeAndOffset(type.kernel, type.id, name, &id, &pos) == S_OK &&
            type.symbols->GetTypeSize(type.kernel, id, &size) == S_OK && size == sizeof(T) &&
            pos <= type.size && size <= type.size - pos) offset = pos;
    }
    bool Read(IDebugDataSpaces* memory, ULONG64 address, T& value) const {
        return offset && address <= ~0ULL - *offset && ReadRecord(memory, address + *offset, value);
    }
};

// 逐结点核对双向链接。遇到断链、重复或预算上限即停止，不猜测下一页内容。
template<class F>
bool WalkList(IDebugDataSpaces* memory, ULONG64 head, ULONG offset, ULONG& budget, F visit) {
    Links first{};
    if (!KernelObject(head) || !ReadRecord(memory, head, first)) return false;
    ULONG64 previous = head;
    ULONG64 next = first.next;
    std::set<ULONG64> seen;
    while (next != head) {
        Links link{};
        if (!budget || !KernelObject(next) || !KernelObject(next - offset) || !seen.insert(next).second ||
            !ReadRecord(memory, next, link) || link.previous != previous || !KernelObject(link.next)) return false;
        --budget;
        if (!visit(next - offset)) return false;
        previous = next;
        next = link.next;
    }
    return previous == first.previous;
}

} // namespace

struct Session::ThreadLayout {
    Field<UCHAR> kind, state, reason;
    Field<ULONG64> pid, tid;
    explicit ThreadLayout(const KernelType& type)
        : kind(type, "Tcb.Header.Type"), state(type, "Tcb.State"), reason(type, "Tcb.WaitReason"),
          pid(type, "Cid.UniqueProcess"), tid(type, "Cid.UniqueThread") {}
};

bool Session::Location(Object& target, ULONG64 ip, std::unordered_map<ULONG, std::string>* states) {
    target.Address("ip", ip);
    std::string mapping;
    const auto* item = Owner(ip, mapping);
    target.Text("mapping", mapping);
    if (!item) return false;
    target.Text("moduleId", item->Id());
    target.Text("module", item->name);
    target.Address("rva", ip - item->params.Base);
    // 地址标签不是函数边界证明。仅在已可用的符号上给出最近标签和相对偏移。
    DEBUG_MODULE_PARAMETERS params{};
    if (symbols_->GetModuleParameters(1, nullptr, item->index, &params) != S_OK || params.Base != item->params.Base ||
        (params.SymbolType != DEBUG_SYMTYPE_PDB && params.SymbolType != DEBUG_SYMTYPE_DIA &&
         params.SymbolType != DEBUG_SYMTYPE_EXPORT)) return true;
    // 同一次展开通常有很多帧属于同一模块。只在本次展开中复用其文件核验结果。
    const auto state = states && states->contains(item->index) ? states->at(item->index) : Inspect(*item).state;
    if (states) states->try_emplace(item->index, state);
    if (state != "matched" && state != "exports") return true;
    wchar_t name[1024]{};
    ULONG64 delta{};
    if (symbols_->GetNameByOffsetWide(ip, name, 1024, nullptr, &delta) == S_OK && delta <= ip - params.Base) {
        const auto text = WideToUtf8(name);
        if (text.find('!') != text.npos) {
            target.Text("symbol", text);
            target.Address("displacement", delta);
        }
    }
    return true;
}

bool Session::SavedContext(CONTEXT& context) {
    if (!IsException(code_)) return false;
    const ULONG64 address = code_ == 0x3b ? args_[2] : args_[3];
    // 有效控制上下文中保存的 RIP=0 仍是一条可供比对的事实。能否展开另由 Stack 判定。
    return KernelObject(address) && ReadRecord(memory_.Get(), address, context) &&
           (context.ContextFlags & CONTEXT_CONTROL) == CONTEXT_CONTROL;
}

void Session::Fault(Result& result, bool detailed) {
    auto& data = result.data;
    if (detailed && code_ != 0x7e && code_ != 0x1000007e)
        throw std::runtime_error("只有 0x7E 系列访问违规或页面调入失败可核对目标地址。");
    const auto ip = FaultIP(code_, args_.data());
    if (!ip) {
        // 仅在异常记录明确为执行零、保存上下文也指向零时接纳。不能放宽通用
        // Stack 的可展开要求，否则 DbgEng 可能以当前线程替代未给定的 IP。
        EXCEPTION_RECORD64 record{};
        CONTEXT saved{};
        if ((code_ != 0x7e && code_ != 0x1000007e) || static_cast<ULONG>(args_[0]) != EXCEPTION_ACCESS_VIOLATION ||
            args_[1] != 0 || !KernelObject(args_[2]) || !ReadRecord(memory_.Get(), args_[2], record) ||
            record.ExceptionCode != EXCEPTION_ACCESS_VIOLATION || record.ExceptionAddress != 0 ||
            record.NumberParameters != 2 || record.ExceptionInformation[0] != 8 || record.ExceptionInformation[1] != 0 ||
            !KernelObject(args_[3]) || !ReadRecord(memory_.Get(), args_[3], saved) ||
            (saved.ContextFlags & CONTEXT_CONTROL) != CONTEXT_CONTROL || saved.Rip != 0 || !KernelObject(saved.Rsp))
            throw std::runtime_error("此停止码或参数没有可信的直接故障 IP，不能用当前调试器位置替代。");
        data.Flag("nullExecution", true);
        data.Address("ip", ip);
        data.Text("mapping", "missing");
        data.Text("exceptionRecord", "match");
        data.Text("exceptionCode", Hex(record.ExceptionCode, 8));
        data.Address("exceptionAddress", record.ExceptionAddress);
        data.Text("contextIP", "match");
        data.Address("savedIP", saved.Rip);
        data.Text("accessStatus", "verified");
        data.Text("access", "execute");
        data.Address("accessAddress", record.ExceptionInformation[1]);
        if (detailed) {
            data.Flag("detailed", true);
            data.Text("targetClass", "zero");
            data.Text("targetMapping", "missing");
            data.Text("targetPage", "not_checked");
        }
        result.Partial("停止参数、异常记录和保存 RIP 印证零地址执行，未取得可归属的调用方。");
        return;
    }
    if (Location(data, ip)) data.Optional("mnemonic", Mnemonic(memory_.Get(), control_.Get(), ip));
    else result.Partial("故障地址不能唯一映射到已加载模块。");
    if (!IsException(code_)) return;
    CONTEXT saved{};
    // 0x7E 系列有独立的异常记录可比对。0x3B 仍要求已保存的控制地址非零。
    const bool contextRead = SavedContext(saved) && (code_ != 0x3b || saved.Rip);
    const bool contextMatch = contextRead && saved.Rip == ip;
    bool accessVerified = false;
    if (code_ != 0x3b) {
        const bool inPage = static_cast<ULONG>(args_[0]) == EXCEPTION_IN_PAGE_ERROR;
        if (detailed && contextRead && !contextMatch)
            throw std::runtime_error("保存的 RIP 与停止参数冲突，未追加读取访问目标或下层状态。");
        EXCEPTION_RECORD64 record{};
        const bool captured = (!inPage || KernelObject(args_[2])) && (inPage && !detailed ?
            InPagePrefix(memory_.Get(), args_[2], record) : ReadRecord(memory_.Get(), args_[2], record));
        if (inPage && detailed && !captured)
            throw std::runtime_error("页面调入异常记录不完整，无法核验第三参数中的下层状态。");
        const bool excess = inPage && captured && record.NumberParameters > 3;
        const bool read = captured && record.ExceptionCode && record.ExceptionAddress && !excess &&
                          record.NumberParameters <= EXCEPTION_MAXIMUM_PARAMETERS;
        const bool match = read && record.ExceptionAddress == ip && record.ExceptionCode == static_cast<ULONG>(args_[0]) &&
                           (!inPage || StatusEncoding(args_[0]));
        data.Text("exceptionRecord", !read ? "missing" : match ? "match" : "mismatch");
        if (!match) result.Partial(excess ? "页面调入异常记录声明了超过三个参数，布局未核实。" :
                                   read ? "异常记录与停止码参数冲突。" : "无法读取所需的异常记录。");
        if (read) {
            data.Text("exceptionCode", Hex(record.ExceptionCode, 8));
            data.Address("exceptionAddress", record.ExceptionAddress);
        }
        const bool memoryFault = match && (inPage || record.ExceptionCode == EXCEPTION_ACCESS_VIOLATION);
        if (memoryFault && record.NumberParameters < (inPage ? 3U : 2U)) {
            data.Text(inPage ? "inPageStatus" : "accessStatus", "missing_parameters");
            result.Partial(inPage ? "页面调入异常记录声明的参数不足三项，无法核验下层状态。" :
                           "异常位置相符，但访问违规记录缺少操作类型或目标地址参数。");
        } else if (memoryFault) {
            const auto access = record.ExceptionInformation[0];
            if (access == 0 || access == 1 || access == 8) {
                if (!inPage) data.Text("accessStatus", "verified");
                else if (!detailed) data.Text("inPageStatus", "available");
                else InPageError(result, record.ExceptionInformation[2]);
                data.Text("access", access == 8 ? "execute" : access == 1 ? "write" : "read");
                data.Address("accessAddress", record.ExceptionInformation[1]);
                accessVerified = true;
                if (detailed) {
                    // 唯一的来源为已经核验的异常记录。不接收地址，也不输出读取的内容。
                    const auto address = record.ExceptionInformation[1];
                    const bool kernel = KernelAddress(address);
                    data.Flag("detailed", true);
                    data.Text("targetClass", !address ? "zero" : address < 0x10000 ? "low" : kernel ? "kernel" : "other");
                    std::string mapping;
                    const auto* item = Owner(address, mapping);
                    data.Text("targetMapping", mapping);
                    if (item) data.Text("targetModuleId", item->Id());
                    if (mapping == "partial" || mapping == "ambiguous")
                        result.Partial("访问目标的模块映射不完整或不唯一。");
                    BYTE byte{};
                    if (!kernel) data.Text("targetPage", "not_checked");
                    else if (ReadRecord(memory_.Get(), address, byte)) data.Text("targetPage", "captured");
                    else {
                        data.Text("targetPage", "unavailable");
                        result.Partial("调试器无法从转储读取目标处一个字节，不能据此判断运行时页权限。");
                    }
                }
            } else {
                data.Text(inPage ? "inPageStatus" : "accessStatus", "unknown_operation");
                result.Partial(inPage ? "页面调入记录的操作类型无法识别，未解释目标地址与下层状态。" :
                               "异常位置相符，但访问违规记录中的操作类型无法识别，未解释目标地址。");
            }
        }
    }
    if (detailed && !accessVerified)
        throw std::runtime_error("异常记录未能核验访问类型与目标地址。");
    data.Text("contextIP", !contextRead ? "missing" : contextMatch ? "match" : "mismatch");
    if (contextRead) data.Address("savedIP", saved.Rip);
    if (!contextMatch) result.Partial(contextRead ? "保存的 RIP 与停止码参数冲突。" : "缺少有效的异常上下文。");
}

std::string Session::AddThread(ULONG64 address, ULONG64 process, ULONG64 nt, bool current) {
    KernelType type{symbols_.Get(), nt};
    if (!nt || !type.Init("_ETHREAD")) type.size = 0;
    return AddThread(address, process, ThreadLayout(type), current);
}

std::string Session::AddThread(ULONG64 address, ULONG64 process, const ThreadLayout& fields, bool current,
                               std::optional<ULONG64> expectedPid, bool allowUntypedCurrent) {
    if (!KernelObject(address)) return {};
    const auto existing = threadIds_.find(address);
    if (existing == threadIds_.end() && threads_.size() >= kMaxThreads) return {};
    ThreadRecord thread;
    auto* memory = memory_.Get();
    UCHAR kind{};
    const bool typed = fields.kind.Read(memory, address, kind) && kind == 6;
    ULONG64 pid{};
    const bool hasPid = typed && fields.pid.Read(memory, address, pid);
    // 仅 DbgEng 当前线程的基础枚举允许无类型。由停止参数或 IRP 指向同一对象
    // 时仍须重新核实 ETHREAD 类型，不能因已持有线程 ID 而跳过。
    if ((!typed && !(current && allowUntypedCurrent)) || (expectedPid && (!hasPid || pid != *expectedPid))) return {};
    if (existing == threadIds_.end()) thread.id = "t" + std::to_string(nextThreadId_++);
    else {
        const auto& old = threads_[existing->second];
        if (old.process && process && old.process != process) return {};
        thread.id = old.id;
        if (!process) process = old.process;
        current = current || old.current;
    }
    thread.address = address;
    thread.process = process;
    thread.current = current;
    auto& data = thread.data;
    data.Text("id", thread.id);
    data.Address("address", address);
    data.Flag("current", current);
    if (process) data.Address("process", process);
    if (typed) {
        ULONG64 tid{};
        UCHAR state{}, reason{};
        if (hasPid) data.Address("pid", pid);
        if (fields.tid.Read(memory, address, tid)) data.Address("tid", tid);
        if (fields.state.Read(memory, address, state)) {
            data.Number("state", state);
            // 离开等待态后，WaitReason 可能仍含历史值。
            if (state == 5 && fields.reason.Read(memory, address, reason)) data.Number("waitReason", reason);
        }
    }
    if (existing == threadIds_.end()) {
        threadIds_[address] = threads_.size();
        threads_.push_back(thread);
    } else threads_[existing->second] = thread;
    return thread.id;
}

void Session::ScanThreads() {
    if (threadsScanned_) return;
    threadsScanned_ = true;
    threadsComplete_ = false;
    processListRead_ = false;
    processHeadSource_.clear();
    threadLimit_.clear();
    const auto* kernel = TypedKernel();
    const ULONG64 nt = kernel ? kernel->params.Base : 0;
    KernelType process{symbols_.Get(), nt}, thread{symbols_.Get(), nt};
    if (!nt || !thread.Init("_ETHREAD")) thread.size = 0;
    const ThreadLayout fields(thread);
    ULONG64 current{};
    if (system_->GetCurrentThreadDataOffset(&current) == S_OK && KernelObject(current))
        AddThread(current, 0, fields, true, std::nullopt, true);
    if (!nt || !process.Init("_EPROCESS")) process.size = 0;
    const Field<ULONG64> processId(process, "UniqueProcessId");
    const auto processLinks = Field<Links>(process, "ActiveProcessLinks").offset;
    const auto threadHead = Field<Links>(process, "ThreadListHead").offset;
    const auto threadLinks = Field<Links>(thread, "ThreadListEntry").offset;
    if (!processId.offset || !fields.pid.offset || !fields.kind.offset || !processLinks || !threadHead || !threadLinks) {
        threadLimit_ = "缺少匹配的内核符号或线程枚举所需类型，只能返回已知线程。";
        return;
    }
    ULONG64 head{};
    ULONG read{};
    if (memory_->ReadDebuggerData(DEBUG_DATA_PsActiveProcessHeadAddr, &head, sizeof(head), &read) == S_OK &&
        read == sizeof(head) && KernelObject(head)) {
        processHeadSource_ = "debugger";
        if (KernelObject(headerProcessHead_) && headerProcessHead_ != head) {
            threadLimit_ = "引擎与转储头的活动进程链表地址冲突，未枚举。";
            return;
        }
    } else if (KernelObject(headerProcessHead_)) {
        head = headerProcessHead_;
        processHeadSource_ = "header";
    } else if (symbols_->GetOffsetByName("nt!PsActiveProcessHead", &head) == S_OK && KernelObject(head))
        processHeadSource_ = "symbol";
    else {
        threadLimit_ = "转储未提供可用的活动进程链表头。";
        return;
    }
    ULONG processes = kMaxProcesses, remaining = kMaxThreads;
    bool allThreads = true;
    bool allProcesses = WalkList(memory_.Get(), head, *processLinks, processes, [&](ULONG64 address) {
        processListRead_ = true;
        if (address > ~0ULL - *threadHead) return false;
        ULONG64 pid{};
        if (!processId.Read(memory_.Get(), address, pid)) {
            allThreads = false;
            return true;
        }
        bool ok = WalkList(memory_.Get(), address + *threadHead, *threadLinks, remaining, [&](ULONG64 threadAddress) {
            if (AddThread(threadAddress, address, fields, threadAddress == current, pid).empty()) allThreads = false;
            return true;
        });
        allThreads = allThreads && ok;
        return remaining != 0;
    });
    threadsComplete_ = processListRead_ && allProcesses && allThreads && !threads_.empty();
    if (!threadsComplete_) threadLimit_ = !remaining || !processes ? "进程或线程达到枚举上限。" :
        "部分进程或线程页不可读、对象类型不符或链表不完整，当前仅含可验证的子集。";
}

void Session::Threads(const Fields& fields, Result& result) {
    Validate(fields, {"offset", "limit"});
    ScanThreads();
    const auto total = static_cast<ULONG>(threads_.size());
    auto first = Value(fields, "offset", 0, total);
    auto end = std::min(total, first + Value(fields, "limit", 128, 512, 1));
    if (!threadsComplete_) result.Partial(threadLimit_);
    std::vector<std::string> list;
    for (auto i = first; i < end; ++i) list.push_back(threads_[i].data.Json());
    result.data.Page(total, first, end);
    const bool knownOther = std::any_of(threads_.begin(), threads_.end(), [](const ThreadRecord& t) { return !t.current; });
    result.data.Text("scope", processListRead_ ? "process_list" :
        threads_.empty() ? "unavailable" : knownOther ? "known_only" : "current_only");
    result.data.Optional("headSource", processHeadSource_);
    result.data.Raw("threads", Array(list));
}

void Session::Stack(const Fields& fields, Result& result) {
    Validate(fields, {"threadId", "limit"});
    const auto target = Get(fields, "threadId", "current");
    const auto limit = Value(fields, "limit", 64, 256, 1);
    std::vector<DEBUG_STACK_FRAME_EX> frames(limit + 1);
    ULONG count{};
    HRESULT status{};
    bool restored = true;
    if (target == "exception") {
        CONTEXT saved{};
        if (!SavedContext(saved) || !saved.Rip || !saved.Rsp)
            throw std::runtime_error("转储未保留可展开的 x64 异常上下文。");
        if (saved.Rip != FaultIP(code_, args_.data())) result.Partial("本次使用保存的上下文，其 RIP 与停止码参数不一致。");
        std::vector<CONTEXT> context(limit + 1);
        status = control_->GetContextStackTraceEx(&saved, sizeof(saved), frames.data(), limit + 1, context.data(),
            static_cast<ULONG>(context.size() * sizeof(CONTEXT)), sizeof(CONTEXT), &count);
        if (count && frames.front().InstructionOffset != saved.Rip)
            throw std::runtime_error("返回的栈顶与目标异常上下文不一致。");
    } else {
        const ThreadRecord* thread = nullptr;
        if (target != "current") {
            auto it = std::find_if(threads_.begin(), threads_.end(), [&](const ThreadRecord& t) { return t.id == target; });
            if (it == threads_.end()) throw std::runtime_error("线程标识无效或已过期，请先重新查询线程。");
            if (!it->current) thread = &*it;
        }
        if (!thread) status = control_->GetStackTraceEx(0, 0, 0, frames.data(), limit + 1, &count);
        else {
            // 内核地址空间是共享的。只切换隐式线程，绝不切换到目标用户进程地址空间。
            ULONG64 oldThread{}, actual{}, stack{}, ip{};
            if (system_->GetImplicitThreadDataOffset(&oldThread) != S_OK || !KernelObject(oldThread))
                throw std::runtime_error("无法保存原隐式线程，未尝试切换。");
            const auto nt = TypedKernel();
            KernelType type{symbols_.Get(), nt ? nt->params.Base : 0};
            ULONG64 low{}, high{};
            if (!nt || !type.Init("_ETHREAD") ||
                !type.Read(memory_.Get(), thread->address, "Tcb.StackBase", high) ||
                !type.Read(memory_.Get(), thread->address, "Tcb.StackLimit", low) ||
                !KernelObject(low) || !KernelObject(high) || high <= low)
                throw std::runtime_error("目标线程缺少可核验的内核栈范围，未尝试切换。");
            const auto switchStatus = system_->SetImplicitThreadDataOffset(thread->address);
            bool switched = switchStatus == S_OK && system_->GetImplicitThreadDataOffset(&actual) == S_OK &&
                actual == thread->address && registers_->GetStackOffset(&stack) == S_OK &&
                stack >= low && stack < high && registers_->GetInstructionOffset(&ip) == S_OK && KernelAddress(ip);
            if (switched) {
                status = control_->GetStackTraceEx(0, stack, ip, frames.data(), limit + 1, &count);
                if (count && frames.front().InstructionOffset != ip) switched = false;
            }
            // 即使目标上下文切换失败，也要回读原先选择。失败时进程结束，严禁继续调查。
            if (system_->GetImplicitThreadDataOffset(&actual) != S_OK || actual != oldThread)
                system_->SetImplicitThreadDataOffset(oldThread);
            restored = system_->GetImplicitThreadDataOffset(&actual) == S_OK && actual == oldThread;
            if (!restored) {
                dirty_ = true;
                result.Partial("引擎无法恢复原线程上下文，必须重开会话。");
            }
            if (!switched) throw std::runtime_error(restored ? "无法核验目标内核栈或线程切换失败，未返回其他线程的栈。" :
                "无法切换至目标线程且原上下文无法恢复，必须重开会话。");
        }
    }
    if (count > frames.size()) throw std::runtime_error("调试器返回了无效的栈帧数。");
    if (status != S_OK) result.Partial("调用栈读取不完整，" + HResultText(status) + "。");
    if (!count) result.Partial("没有可核验的栈帧，可能缺少栈页或展开信息。");
    if (count > limit) result.Partial("栈帧超过本次请求上限，已明确截断。");
    std::vector<std::string> items;
    std::unordered_map<ULONG, std::string> states;
    bool unmapped = false, suspectStack = false;
    for (ULONG i = 0; i < std::min(limit, count); ++i) {
        const auto& frame = frames[i];
        if (!frame.InstructionOffset) {
            result.Partial("存在空指令地址，已在该帧停止。");
            break;
        }
        Object data;
        data.Number("index", i);
        data.Address("stack", frame.StackOffset);
        data.Address("returnAddress", frame.ReturnOffset);
        if (!Location(data, frame.InstructionOffset, &states)) unmapped = true;
        if (!KernelAddress(frame.StackOffset) || (i && frame.StackOffset < frames[i - 1].StackOffset))
            suspectStack = true;
        items.push_back(data.Json());
    }
    if (count == 1) result.Partial("仅取得栈顶，无法交叉检查调用者。");
    // DbgEng 可能在缺少展开信息时以 S_OK 返回部分记录。保留这些帧，但不可宣称已核实整条调用链。
    if (unmapped) result.Partial("存在无法唯一映射到已加载模块的栈帧。");
    if (suspectStack) result.Partial("栈指针超出内核范围或回退，不能确认连续展开。");
    if (count && count <= limit && frames[count - 1].ReturnOffset)
        result.Partial("末帧仍有未展开的返回地址，可能缺少栈页或展开信息。");
    result.data.Text("threadId", target);
    result.data.Raw("frames", Array(items));
    result.data.Flag("truncated", count > limit);
    result.data.Flag("contextRestored", restored);
}

} // namespace kda::v2
