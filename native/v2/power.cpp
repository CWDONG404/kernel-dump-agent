#include "engine.h"

namespace kda::v2 {

void Session::Power(Result& result, bool detailed) {
    if (code_ != 0x9f || (args_[0] != 3 && args_[0] != 4))
        throw std::runtime_error("此动作仅适用于 DRIVER_POWER_STATE_FAILURE 的子类型 3 与 4。");
    auto& data = result.data;
    std::vector<std::string> layers, devices;
    const bool pnp = args_[0] == 4;
    const auto triage = pnp ? args_[3] : args_[2];
    data.Number("subtype", args_[0]);
    if (triage) data.Address("triage", triage);
    if (pnp) {
        if (args_[1] <= MAXDWORD) data.Number("timeoutSeconds", args_[1]);
        else result.Partial("超时秒数异常。");
        data.Address("blockedThread", args_[2]);
    } else {
        data.Address("pdo", args_[1]);
        data.Address("irp", args_[3]);
    }
    const char* threadObject = "not_checked";
    const char* pdoCheck = "unknown";
    auto finish = [&] {
        data.Text("threadObject", threadObject);
        if (!pnp) data.Text("pdoCheck", pdoCheck);
        data.Raw("layers", Array(layers));
        data.Raw("devices", Array(devices));
    };
    // 不依赖类型布局。仅探测停止参数给出的对象起点，不暴露读取的字节，
    // 也不把起始字节可读当成完整结构已捕获、指针有效或驱动有责任。
    Object pages;
    std::string summary;
    auto probe = [&](const char* key, const char* label, ULONG64 address) {
        BYTE byte{};
        const bool checked = KernelObject(address);
        const bool captured = checked && ReadRecord(memory_.Get(), address, byte);
        pages.Text(key, !checked ? "not_checked" : captured ? "captured" : "unavailable");
        if (!summary.empty()) summary += "、";
        summary += label;
        summary += !checked ? "未检查" : captured ? "可读" : "不可读";
    };
    if (pnp) probe("blockedThread", "PnP 持锁线程", args_[2]);
    else {
        probe("pdo", "PDO", args_[1]);
        probe("irp", "IRP", args_[3]);
    }
    probe("triage", "TRIAGE", triage);
    data.Raw("parameterPages", pages.Json());
    const auto* kernel = TypedKernel();
    if (!kernel) {
        if (detailed) throw std::runtime_error("追加电源操作信息需要已核验的内核 PDB。");
        result.Partial("缺少已核验的内核 PDB。仅检查参数起始字节，" + summary +
            "。不能由此确认结构完整或驱动责任，未按猜测偏移解析。");
        return finish();
    }
    if (detailed) data.Flag("detailed", true);
    const auto nt = kernel->params.Base;
    auto* symbols = symbols_.Get();
    auto* memory = memory_.Get();
    KernelType triageType{symbols, nt};
    USHORT signature{}, revision{};
    bool verified = KernelObject(triage) &&
        triageType.Init(pnp ? "_TRIAGE_9F_PNP" : "_TRIAGE_9F_POWER") &&
        triageType.Read(memory, triage, "Signature", signature) && signature == (pnp ? 0x8001 : 0x8000) &&
        triageType.Read(memory, triage, "Revision", revision) && revision == 1;
    data.Flag("triageVerified", verified);
    if (verified) {
        auto pointer = [&](const char* field, const char* key) {
            ULONG64 value{};
            if (triageType.Read(memory, triage, field, value) && KernelObject(value))
                data.Address(key, value);
            else result.Partial(std::string("未取得有效的 ") + field + " 指针。");
        };
        if (pnp) pointer("CompletionQueue", "completionQueue");
        else {
            pointer("IrpList", "irpList");
            pointer("ThreadList", "threadList");
        }
        pointer("DelayedWorkQueue", "delayedWorkQueue");
    } else result.Partial("未取得可验证签名和版本的 TRIAGE 结构，队列信息不可用。");

    auto thread = [&](ULONG64 address) {
        ULONG64 current{};
        const bool isCurrent = system_->GetCurrentThreadDataOffset(&current) == S_OK && current == address;
        auto id = AddThread(address, 0, nt, isCurrent);
        threadObject = id.empty() ? "unavailable" : "verified";
        if (id.empty()) result.Partial("未能核验并登记参数所指的线程对象，不能借用当前线程。");
        else {
            data.Text("threadId", id);
            if (!detailed) return;
            KernelType type{symbols, nt};
            UCHAR kind{}, state{}, reason{};
            if (!type.Init("_ETHREAD") || !type.Read(memory, address, "Tcb.Header.Type", kind) || kind != 6 ||
                !type.Read(memory, address, "Tcb.State", state)) {
                result.Partial("无法核验关联线程的调度状态。");
                return;
            }
            data.Number("threadState", state);
            // WaitReason 可在退出等待后保留旧值，只在等待态下列出。
            if (state == 5) {
                if (type.Read(memory, address, "Tcb.WaitReason", reason)) data.Number("threadWaitReason", reason);
                else result.Partial("关联线程处于等待态，但等待原因不可读。");
            }
        }
    };
    if (pnp) {
        // Arg3 是持有 PnP 锁的线程。Arg4 是 TRIAGE_9F_PNP，绝不能按 IRP 解析。
        thread(args_[2]);
        return finish();
    }
    KernelType request{symbols, nt}, location{symbols, nt}, device{symbols, nt}, driver{symbols, nt};
    if (!device.Init("_DEVICE_OBJECT") || !driver.Init("_DRIVER_OBJECT")) {
        result.Partial("内核符号不含可用的设备或驱动对象类型。");
        return finish();
    }

    // 仅在 DriverStart 等于唯一已加载模块的起始地址时附上模块身份。
    auto describe = [&](Object& layer, ULONG64 address) -> bool {
        USHORT type{};
        ULONG64 driverObject{}, start{};
        layer.Address("device", address);
        if (!KernelObject(address) || !device.Read(memory, address, "Type", type) || type != 3) {
            layer.Text("reason", "设备对象不可读或类型不正确。");
            return false;
        }
        if (!device.Read(memory, address, "DriverObject", driverObject) || !KernelObject(driverObject) ||
            !driver.Read(memory, driverObject, "Type", type) || type != 4) {
            layer.Text("reason", "驱动对象不可读或类型不正确。");
            return false;
        }
        layer.Address("driver", driverObject);
        if (!driver.Read(memory, driverObject, "DriverStart", start) || !KernelAddress(start)) {
            layer.Text("reason", "驱动映像起始地址不可用。");
            return false;
        }
        layer.Address("driverStart", start);
        std::string mapping;
        const auto* item = Owner(start, mapping);
        if (!item || item->params.Base != start) {
            layer.Text("reason", "驱动地址未唯一匹配已加载模块的基址。");
            return false;
        }
        layer.Text("moduleId", item->Id());
        layer.Text("module", item->name);
        return true;
    };

    auto operation = [&](Object& layer, ULONG64 slot, UCHAR minor) {
        // Parameters 是联合体，只有 SET_POWER / QUERY_POWER 可以这样解释。
        if (minor == 2 || minor == 3) {
            ULONG type{}, state{}, shutdown{};
            if (location.Read(memory, slot, "Parameters.Power.Type", type) && type <= 1 &&
                location.Read(memory, slot, "Parameters.Power.State", state) &&
                state >= 1 && state <= (type ? 4u : 6u)) {
                layer.Text("powerStateType", type ? "device" : "system");
                layer.Number("targetState", state);
                if (minor == 2 && location.Read(memory, slot, "Parameters.Power.ShutdownType", shutdown) &&
                    shutdown <= 8) layer.Number("shutdownType", shutdown);
            } else result.Partial("电源目标类型或状态缺页、未指定或超出已知范围。");
        }
        // 槽中有完成回调只证明快照保存了该指针，不证明已调用、已完成或由该模块阻塞。
        ULONG64 routine{};
        UCHAR control{};
        if (!location.Read(memory, slot, "CompletionRoutine", routine)) {
            result.Partial("未能读取电源请求槽的完成回调字段。");
            return;
        }
        layer.Address("completionRoutine", routine);
        if (!routine) return;
        if (location.Read(memory, slot, "Control", control)) layer.Number("completionControl", control);
        else result.Partial("完成回调控制位不可读。");
        if (!KernelAddress(routine)) {
            result.Partial("完成回调地址不在可核验的内核范围内。");
            return;
        }
        std::string mapping;
        const auto* owner = Owner(routine, mapping);
        layer.Text("completionMapping", mapping);
        if (owner) layer.Text("completionModuleId", owner->Id());
        else result.Partial("完成回调未唯一映射到已加载模块。");
    };

    const ULONG64 irp = args_[3];
    ULONG64 activeDevice{};
    auto readIrp = [&] {
        if (!request.Init("_IRP") || !location.Init("_IO_STACK_LOCATION")) {
            result.Partial("未取得 IRP 或 I/O 栈位置类型。");
            return;
        }
        USHORT type{}, bytes{};
        UCHAR count{}, current{};
        ULONG64 slot{};
        if (!KernelObject(irp) || !request.Read(memory, irp, "Type", type) || type != 6 ||
            !request.Read(memory, irp, "Size", bytes) || irp > ~0ULL - bytes ||
            !request.Read(memory, irp, "StackCount", count) || !count || count > 64 ||
            !request.Read(memory, irp, "CurrentLocation", current) || !current || current > count ||
            !request.Read(memory, irp, "Tail.Overlay.CurrentStackLocation", slot) ||
            request.size + location.size * count > bytes || slot != irp + request.size + location.size * (current - 1)) {
            result.Partial("IRP 缺页或类型、长度、栈数量、当前位置与实际槽地址未能一致。");
            return;
        }
        data.Number("currentLocation", current);
        data.Number("stackCount", count);
        ULONG64 requestor{};
        if (request.Read(memory, irp, "Tail.Overlay.Thread", requestor) && KernelObject(requestor)) {
            // 这里是请求关联线程，不能把它标成持锁者或认定为阻塞源。
            data.Address("requestThread", requestor);
            thread(requestor);
        }
        for (ULONG index = current; index <= count; ++index, slot += location.size) {
            Object layer;
            UCHAR major{}, minor{};
            ULONG64 address{};
            layer.Number("index", index);
            layer.Flag("current", index == current);
            if (!location.Read(memory, slot, "MajorFunction", major) || !location.Read(memory, slot, "MinorFunction", minor)) {
                layer.Text("reason", "当前栈位置缺页。");
                result.Partial("有 IRP 栈位置不可读。");
            } else {
                layer.Number("major", major);
                layer.Number("minor", minor);
                if (major != 0x16 || minor > 3) {
                    layer.Text("reason", "此槽不是可核验的电源请求，不据此标注设备归属。");
                    result.Partial("有 I/O 栈位置未通过电源请求校验。");
                } else if (!location.Read(memory, slot, "DeviceObject", address)) {
                    layer.Text("reason", "此槽的设备对象指针不可读。");
                    result.Partial("有 IRP 栈位置无法取得设备地址。");
                } else if (!describe(layer, address)) {
                    result.Partial("有 IRP 栈位置无法验证设备归属。");
                } else {
                    if (index == current) activeDevice = address;
                    if (detailed) operation(layer, slot, minor);
                }
            }
            layers.push_back(layer.Json());
        }
    };
    readIrp();

    // 设备的附加顺序和请求经过的槽是两套独立事实，不能跨链补齐。
    ULONG64 address = args_[1];
    std::set<ULONG64> visited;
    bool corroborated = false;
    if (!address) result.Partial("未提供 PDO 指针。");
    while (address) {
        if (devices.size() >= 64 || !visited.insert(address).second) {
            result.Partial("设备链出现循环或超过 64 层，已停止。");
            break;
        }
        Object layer;
        layer.Number("index", devices.size());
        const bool mapped = describe(layer, address);
        const bool match = mapped && address == activeDevice;
        if (match) corroborated = true;
        layer.Flag("current", match);
        devices.push_back(layer.Json());
        if (!mapped) {
            result.Partial("PDO 或附加设备链无法完整核验。");
            break;
        }
        ULONG64 next{};
        if (!device.Read(memory, address, "AttachedDevice", next)) {
            result.Partial("附加设备指针不可读。");
            break;
        }
        address = next;
    }
    if (activeDevice) {
        if (corroborated) pdoCheck = "matched";
        else if (args_[1] && !address) {
            pdoCheck = "not_seen";
            result.Partial("PDO 附加链已遍历至末端，未见当前 IRP 槽的设备对象。");
        } else {
            pdoCheck = "incomplete";
            result.Partial("PDO 附加链未能完整遍历，无法交叉核对当前 IRP 设备。");
        }
    }
    finish();
}

} // namespace kda::v2
