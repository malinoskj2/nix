# RTX 5090 undervolt

`home` runs its RTX 5090 Founders Edition on the undervolt tuned on Windows with MSI
Afterburner 4.6.6 (driver 621.40, 2026-11-28, Afterburner profile 5):

- the core reaches 2895 MHz at 900 mV and never goes above 900 mV;
- curve points below 900 mV run +390 MHz;
- memory +3000 MHz in Afterburner's units;
- power limit 575 W (100%) and automatic fans.

On Windows that gave stock performance within about 2%, with 70–80 W less power and a
card 4–5 °C cooler.

## How it is applied

[`hosts/home/gpu-undervolt.nix`](../hosts/home/gpu-undervolt.nix) configures
[LACT](https://github.com/ilya-zlobintsev/LACT) through nixpkgs' `services.lact`
module, with `pkgs.unstable.lact` (0.10.1). Its root daemon, `lactd`, applies the
settings at boot and after every resume, and resets the card to stock when it stops.
LACT edits the same NvAPI V/F curve Afterburner edits on Windows, so the curve is
reproduced point for point rather than approximated:

| Curve points | Offset |
|---|---|
| below 900 mV | `coreOffset` (+390) |
| 900 mV | `coreClock` − factory clock = 2895 − 2002 = +893 |
| above 900 mV | `coreClock` − factory clock, so each one sits at 2895 MHz |

The 5090's factory curve climbs steeply below 940 mV: its 900 mV point is 2002 MHz,
so a flat +390 offset would only reach 2895 MHz at about 940 mV. That is why a plain
offset with a clock lock isn't used.

LACT also locks the core clock to 180–2895 MHz before it writes the curve, and stops
if the lock fails, so the curve offsets never run without the cap. The flat +390 offset
without a cap reset the driver at 3300 MHz on Windows. The lock also catches a cold card,
whose curve above 940 mV runs a bin or two higher than the stored one.

The module stores the factory curve as measured on driver 615.78.08. Each configured
point carries its voltage, and LACT refuses the whole curve when a point's voltage
doesn't match, as it would after a VBIOS change. The lock and memory offset still apply
then, so the card runs stock but capped at 2895 MHz.

### Memory offset

NVML takes memory offsets at twice Afterburner's value. On this card NVML's range is
−2000 to +6000 MHz, where Afterburner's stops at +3000, so `memoryOffset = 6000`
is Afterburner's +3000. It applies to P0, like Afterburner's. If games turn out to run
in P1 (see below), add `1` to `memoryOffsetPstates`.

### Fans

The config leaves `fan_control_enabled` off. LACT then only hands the fans back to the
driver's automatic control whenever it applies the settings, which is where they already
are.

## Options

All under `gpuUndervolt` in `hosts/home/nvidia.nix`:

| Option | Default | |
|---|---|---|
| `coreClock` | 2895 | MHz at `capVoltage` and above; the locked maximum |
| `capVoltage` | 900 | mV; must be a point on the stored curve |
| `coreOffset` | 390 | MHz for the points below `capVoltage` |
| `memoryOffset` | 6000 | NVML MHz, twice Afterburner's |
| `memoryOffsetPstates` | `[ 0 ]` | |
| `powerLimit` | 575.0 | W |

Fallbacks, if a game crashes, shows artifacts or the kernel logs an Xid:

1. `gpuUndervolt.coreClock = 2865;`
2. `gpuUndervolt.coreClock = 2835;`
3. `gpuUndervolt.memoryOffset = 5000;` (Afterburner +2500)

At 900 mV, 2925 MHz passed on Windows and 2970 MHz reset the driver.

To return to stock until the next boot, stop the daemon: `sudo systemctl stop lactd`.
To turn it off, set `gpuUndervolt.enable = false;`.

## Checking it

Reading needs no root. `gpu-vf-curve` prints the power limit, NVML's core and memory
offsets per P-state, the live core voltage and every curve point with its factory clock
and offset.

After a switch or boot:

```sh
systemctl status lactd
journalctl -b -u lactd | grep -iE 'error|warn|could not'   # expect nothing about the GPU
gpu-vf-curve | head -4   # power limit 575 W, memory offsets P0 +6000
gpu-vf-curve | awk '$2==895 || $2==900 || $2==1000 || $2==1240'
```

Expected: the 895 mV point at 2310 MHz (+390), 900 mV at 2895 (+893), and every point
above at 2895 MHz while the card is cool. Under load the points above 940 mV drop a bin
or two below 2895 as it warms; nothing on the curve rises above 2895.

Under load, with a game or the benchmark below running:

```sh
nvidia-smi --query-gpu=pstate,clocks.gr,clocks.mem,power.draw,temperature.gpu,clocks_event_reasons.active --format=csv -lms 500
watch -n 1 'gpu-vf-curve | sed -n 4p'   # core voltage
lact cli stats
```

Expected: the core clock at or just below 2895 MHz, the voltage at or below 900 mV, and
the memory clock at 17001 MHz in P0 (14001 + 3000). A memory clock of 20001 MHz would
mean NVML's offset isn't doubled after all: set `memoryOffset = 3000`. If the load runs
in P1 with the memory at 13801 MHz, the offset isn't reaching it; see
[Memory offset](#memory-offset).

## Validating stability

Run each from the agent sandbox under an exclusive reservation, or on the host with
nothing else on the GPU, and afterwards check `journalctl -k -b | grep -i xid`:

1. Memory: `gpu-run --exclusive --name "memtest_vulkan undervolt" -- nix run 'nixpkgs#memtest_vulkan'`
   for 10 minutes, watching `clocks.mem`. Expect 0 errors at 17001 MHz.
2. Core: `NIXPKGS_ALLOW_UNFREE=1 gpu-run --exclusive --name "superposition undervolt" -- nix run --impure 'nixpkgs#unigine-superposition'`
   on a display (`sandbox-display up` first in a sandbox), 4K Optimized, looped for 20 minutes.
3. Compare with stock: `sudo systemctl stop lactd`, run the same benchmark, then
   `sudo systemctl start lactd`. Expect the score within about 2%, 70–80 W less power and
   4–5 °C less.
4. Games: play the games that stress the card for an hour each, with `gpu-game` when
   launched from a sandbox. A driver reset, a crash or artifacts means the next fallback.

## After a driver or VBIOS change

Check that `journalctl -b -u lactd` has no `Voltage is immutable` error and that
`gpu-vf-curve` still shows 900 mV at 2895 MHz. If the factory curve moved, run
`gpu-vf-curve --factory` with the card idle and cool, and replace the table in
`gpu-undervolt.nix` with its output. It prints the factory clocks, without LACT's
offsets.
