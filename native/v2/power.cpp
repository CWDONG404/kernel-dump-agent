#include "engine.h"

namespace kda::v2 {

void Session::Power(Result& result) {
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
    auto finish = [&] {
        data.Raw("layers", Array(layers));
        data.Raw("devices", Array(devices));
    };
    const auto* kernel = TypedKernel();
    if (!kernel) {
        result.Partial("缺少已核验的内核 PDB。只列出参数，不按猜测偏移读取线程、IRP 或设备。");
        return finish();
    }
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
        if (id.empty()) result.Partial("参数指向的线程对象不可读或不符合当前内核类型。");
        else data.Text("threadId", id);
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
                } else if (index == current) activeDevice = address;
            }
            layers.push_back(layer.Json());
        }
    };
    readIrp();

    // 设备的附加顺序和请求经过的槽是两套独立事实，不能跨链补齐。
    ULONG64 address = args_[1];
    std::set<ULONG64> visited;
    if (!address) result.Partial("未提供 PDO 指针。");
    while (address) {
        if (devices.size() >= 64 || !visited.insert(address).second) {
            result.Partial("设备链出现循环或超过 64 层，已停止。");
            break;
        }
        Object layer;
        layer.Number("index", devices.size());
        layer.Flag("current", address == activeDevice);
        bool mapped = describe(layer, address);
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
    if (activeDevice && !visited.contains(activeDevice)) result.Partial("未能从 PDO 附加链交叉核对当前 IRP 设备。");
    finish();
}

} // namespace kda::v2
