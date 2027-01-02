#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { uint32_t type; uint8_t voltage_based, reserved[16]; } PointInfo;
typedef struct {
    uint32_t version, mask[8];
    uint8_t reserved[32];
    PointInfo points[255];
} PointsInfo;
typedef struct { uint32_t frequency, voltage; uint8_t reserved[32]; } Tuple;
typedef struct {
    uint32_t type, frequency, voltage;
    Tuple base, offset;
    uint8_t reserved[256];
} PointStatus;
typedef struct {
    uint32_t version, mask[8];
    uint8_t base_supported, reserved[64];
    PointStatus points[255];
} PointsStatus;
typedef struct {
    uint32_t type;
    uint8_t reserved[16];
    union { int32_t offset; uint8_t reserved[16]; } data;
} PointControl;
typedef struct {
    uint32_t version, mask[8];
    uint8_t reserved[32];
    PointControl points[255];
} PointsControl;
typedef struct { uint32_t version, flags, reserved1[8], value, reserved2[8]; } Voltage;
typedef struct { uint32_t version, type, pstate; int32_t offset, min, max; } ClockOffset;

static int device, handle;
static unsigned int power_reads;
static uint32_t power = 574500;
static int32_t core[16] = { [1] = -15 };
static int32_t memory = 500;
static int32_t curve[] = { -390001, 390000, 893000, 803000, 42000 };
static const uint32_t mv[] = { 880, 890, 900, 910 };
static const uint32_t base[] = { 1700, 1830, 2002, 2092 };
static const uint32_t mask[8] = { [0] = 15, [7] = 1u << 30 };

static void trace(const char *name) {
    const char *path = getenv("FIXTURE_TRACE");
    if (!path) abort();
    FILE *file = fopen(path, "a");
    if (!file) abort();
    fprintf(file, "%s\n", name);
    fclose(file);
}

static int failure(const char *kind) {
    const char *mode = getenv("FIXTURE_DRIVER_MODE");
    return mode && strcmp(mode, kind) == 0;
}

#define REQUIRE(condition) do { if (!(condition)) abort(); } while (0)
#define NVML_DEVICE() do { trace(__func__); REQUIRE(dev == &device); } while (0)
#define NVAPI_STRUCT(version_number) do { \
    trace(__func__); \
    REQUIRE(gpu == &handle && out->version == (sizeof(*out) | (version_number << 16))); \
} while (0)

int nvmlInit_v2(void) {
    trace(__func__);
    return failure("init") ? 999 : 0;
}

int nvmlDeviceGetHandleByIndex_v2(uint32_t index, void **out) {
    trace(__func__);
    REQUIRE(index == 0);
    *out = &device;
    return 0;
}

int nvmlDeviceGetSupportedPerformanceStates(void *dev, uint32_t *out, uint32_t size) {
    NVML_DEVICE();
    REQUIRE(size == 16 * sizeof(*out));
    for (int i = 0; i < 16; i++) out[i] = 32;
    out[0] = 3;
    out[1] = 0;
    out[2] = 1;
    return failure("pstates") ? 999 : 0;
}

int nvmlDeviceGetPowerManagementLimit(void *dev, uint32_t *out) {
    NVML_DEVICE();
    *out = power;
    power_reads++;
    if (failure("summary-power-once") && power_reads == 2) return 999;
    if (failure("summary-power") && power == 574500 && power_reads % 2 == 0) return 999;
    return 0;
}

int nvmlDeviceGetPowerManagementDefaultLimit(void *dev, uint32_t *out) {
    NVML_DEVICE();
    *out = 575000;
    return 0;
}

int nvmlDeviceSetPowerManagementLimit(void *dev, uint32_t value) {
    NVML_DEVICE();
    REQUIRE(value == 575000);
    if (!failure("power-stuck")) power = value;
    return 0;
}

static void offset_request(const ClockOffset *data) {
    REQUIRE(data->version == (sizeof(*data) | (1u << 24)));
    REQUIRE(data->pstate < 16 && (data->type == 0 || data->type == 2));
    char line[48];
    snprintf(line, sizeof(line), "clock %u P%u", data->type, data->pstate);
    trace(line);
}

int nvmlDeviceGetClockOffsets(void *dev, ClockOffset *data) {
    NVML_DEVICE();
    offset_request(data);
    data->offset = data->type == 0 ? core[data->pstate] : memory;
    return 0;
}

int nvmlDeviceSetClockOffsets(void *dev, ClockOffset *data) {
    NVML_DEVICE();
    offset_request(data);
    REQUIRE(data->offset == 0);
    if (data->type == 0) core[data->pstate] = data->offset;
    else memory = data->offset;
    return 0;
}

int nvmlDeviceSetGpuLockedClocks(void *dev, uint32_t low, uint32_t high) {
    NVML_DEVICE();
    REQUIRE(low == 180 && high == 2895);
    return failure("lock") ? 999 : 0;
}

int nvmlDeviceResetGpuLockedClocks(void *dev) {
    NVML_DEVICE();
    return 0;
}

static int initialize(void) {
    trace(__func__);
    return 0;
}

static int enumerate(void **handles, uint32_t *count) {
    trace(__func__);
    handles[0] = &handle;
    *count = failure("no-gpu") ? 0 : 1;
    return 0;
}

static int voltage(void *gpu, Voltage *out) {
    NVAPI_STRUCT(1);
    out->value = 900999;
    return 0;
}

static int curve_info(void *gpu, PointsInfo *out) {
    NVAPI_STRUCT(1);
    memcpy(out->mask, mask, sizeof(mask));
    for (int i = 0; i < 4; i++) out->points[i].voltage_based = 1;
    out->points[4].voltage_based = 1;
    out->points[4].type = 1;
    return 0;
}

static int curve_status(void *gpu, PointsStatus *out) {
    NVAPI_STRUCT(3);
    REQUIRE(memcmp(out->mask, mask, sizeof(mask)) == 0);
    for (int i = 0; i < 4; i++) {
        out->points[i].voltage = mv[i] * 1000;
        out->points[i].base.frequency = base[i] * 1000;
        out->points[i].frequency = base[i] * 1000 + curve[i];
    }
    return 0;
}

static int curve_control(void *gpu, PointsControl *out) {
    NVAPI_STRUCT(1);
    REQUIRE(memcmp(out->mask, mask, sizeof(mask)) == 0);
    for (int i = 0; i < 5; i++) {
        out->points[i].reserved[15] = 123;
        out->points[i].data.offset = curve[i];
    }
    return 0;
}

static int set_curve_control(void *gpu, PointsControl *out) {
    NVAPI_STRUCT(1);
    REQUIRE(memcmp(out->mask, mask, sizeof(mask)) == 0);
    for (int i = 0; i < 5; i++) {
        REQUIRE(out->points[i].reserved[15] == 123);
        REQUIRE(out->points[i].data.offset == (i == 4 ? 42000 : 0));
    }
    if (failure("curve")) return 999;
    memset(curve, 0, 4 * sizeof(*curve));
    if (failure("residual-khz")) curve[2] = 999;
    return 0;
}

void *nvapi_QueryInterface(uint32_t id) {
    char line[48];
    snprintf(line, sizeof(line), "query 0x%x", id);
    trace(line);
    switch (id) {
        case 0x0150e828: return initialize;
        case 0xe5ac921f: return enumerate;
        case 0x465f9bcf: return voltage;
        case 0x507b4b59: return curve_info;
        case 0x21537ad4: return curve_status;
        case 0x23f1b133: return curve_control;
        case 0x0733e009: return failure("missing-set-control") ? NULL : set_curve_control;
        default: abort();
    }
}
