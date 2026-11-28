# RTX 5090 undervolt

`home` runs its RTX 5090 Founders Edition on the core undervolt tuned on Windows with
MSI Afterburner 4.6.6 (driver 621.40, 2026-11-28, Afterburner profile 5):

- the core at 2895 MHz at 900 mV, with every curve point above 900 mV flattened to
  2895 MHz;
- curve points below 900 mV at +390 MHz;
- power limit 575 W (100%) and automatic fans.

The profile also ran memory at Afterburner's +3000. Linux starts without a memory
offset until its scale is measured; see [Memory offset](#memory-offset).

On Windows the profile gave stock performance within about 2%, with 70–80 W less power
and a card 4–5 °C cooler.

## How it is applied

[`hosts/home/gpu-undervolt.nix`](../hosts/home/gpu-undervolt.nix) configures
[LACT](https://github.com/ilya-zlobintsev/LACT) through nixpkgs' `services.lact`
module, with `pkgs.unstable.lact` (0.10.1). Its root daemon, `lactd`, applies the
settings at boot and after every resume (see [Sleep](#sleep)), and resets the card to
stock when it stops.
LACT edits the same NvAPI V/F curve Afterburner edits on Windows, so the curve is
reproduced point for point:

| Curve points | Offset |
|---|---|
| below 900 mV | `coreOffset` (+390) |
| 900 mV | `coreClock` − factory clock = 2895 − 2002 = +893 |
| above 900 mV | `coreClock` − factory clock, so each one sits at 2895 MHz |

The 5090's factory curve climbs steeply below 940 mV: its 900 mV point is 2002 MHz,
so a flat +390 offset would only reach 2895 MHz at about 940 mV. That is why a plain
offset with a clock lock isn't used.

The flat +390 offset without a cap reset the driver at 3300 MHz on Windows, so the
curve never runs without the core clock lock (180–2895 MHz). `gpu-undervolt`, not
LACT, sets that lock: lactd's `ExecStartPre` runs `gpu-undervolt lock`, and lactd
doesn't start if it fails. LACT 0.10.1 releases a lock it set itself before resetting
the curve, both when it stops and on every reapply, and carries on if that reset fails,
which can leave a modified curve uncapped. A lock set outside LACT survives both, so the
curve stays capped whatever LACT's cleanup does. LACT then applies the power limit, NVML
clock offsets and the curve, stopping at the first error.

### 900 mV is an operating point, not a ceiling

Nothing on Linux enforces a maximum voltage. 900 mV is where the card should settle
under load because the 900 mV point is the lowest one at 2895 MHz and the clock is
locked at 2895 MHz, so the driver has no reason to pick a higher point. Power and
thermal limits only pull it lower. Whether it really stays at or below 900 mV has to
be read under load (see [Checking it](#checking-it)); a VBIOS or driver change, or a
curve that shifts with temperature, can move it.

What the card does in each state:

- **Undervolt applied:** about 2895 MHz at about 900 mV under load, the points above
  940 mV dropping a bin or two below 2895 MHz as it warms.
- **Stock** (lactd stopped, or reset by the check below): the factory curve and the
  575 W limit. Under a heavy CUDA load on driver 615.78.08 it ran 2722 MHz at 1020 mV,
  power-limited at 575 W.
- **Partial apply**, where lactd failed after the lock: the factory curve capped at
  2895 MHz, which it reaches at 1065 mV, plus any memory offset already written. That
  isn't a tested state, so the check below resets it to stock.

### The check after lactd

lactd logs a failed apply and keeps running with whatever it wrote before the failure.
`gpu-undervolt-verify.service`, a oneshot after `lactd`, reads back what the card is
running and compares it with what the module configured: the power limit, NVML's core
and memory offsets in every P-state, the clock lock and every curve point's voltage and
offset. NVML has no getter for the clock lock, so the lock is the helper's own record,
`/run/gpu-undervolt/lock`, of the lock it set without an NVML error.

It waits up to 45 seconds for a match. On a mismatch it restarts `lactd` once and
waits again. If that fails too, it exits failed, so it shows in `systemctl --failed` and
its journal lists each mismatch, after resetting the card to stock:

1. It stops `lactd` and confirms with `systemctl is-active` that it is inactive. If it
   isn't, it writes nothing to the GPU, since lactd could still be writing it.
2. It sets the 2895 MHz clock lock again before any reset step, in case lactd's own
   cleanup released it.
3. It zeroes the core and memory offsets in every P-state, the curve and the power
   limit, trying each step even when an earlier one fails, and every P-state 0–15 if
   NVML can't list them.
4. It reads the core offsets and curve back, and releases the lock only when they read
   as stock, so a failed reset never leaves them running uncapped. If they aren't stock,
   the journal says either that it kept the lock, which is in place, or, when setting the
   lock failed, that it issued no unlock but no lock is known to be in place.
5. It logs "back at stock" only when every step succeeded and read back; otherwise it
   lists what failed and says the GPU isn't confirmed stock.

Every `systemctl` call it makes is bounded at 45 seconds, and lactd stops within 30,
so the worst case stays inside the unit's 5-minute timeout. After the verifier's reset
the card stays stock until the next boot or switch.

### Sleep

lactd's own resume handler reapplies the settings about 2 seconds after resume, without
waiting for anything else, and the driver may drop the clock lock over sleep. So
`gpu-undervolt-suspend.service` stops lactd before sleep and resets the card to stock as
the check does, releasing the lock only once stock reads back. `sleep.target` requires
it, so if lactd doesn't stop or the reset doesn't read back stock, the sleep doesn't
happen and the unit shows in `systemctl --failed`, with the card as the reset left it.
After resume, `gpu-undervolt-resume.service` restarts the check, which starts lactd through its usual
lock-gated startup. If the lock can't be set, lactd doesn't start, and the check resets
the card to stock and fails. A check that already failed, or a manual reset, keeps lactd
stopped until the next boot or switch.

### Fans

The config leaves `fan_control_enabled` off. LACT then only hands the fans back to the
driver's automatic control whenever it applies the settings, which is where they already
are.

## Options

All under `gpuUndervolt`, enabled in `hosts/home/nvidia.nix`:

| Option | Default | |
|---|---|---|
| `coreClock` | 2895 | MHz at `capVoltage` and above; the locked maximum |
| `capVoltage` | 900 | mV, the intended operating point; must be a point on the stored curve |
| `coreOffset` | 390 | MHz for the points below `capVoltage` |
| `memoryOffset` | 0 | NVML MHz; see [Memory offset](#memory-offset) |
| `powerLimit` | 575.0 | W |

Fallbacks, if a game crashes, shows artifacts or the kernel logs an Xid:

1. `gpuUndervolt.coreClock = 2865;`
2. `gpuUndervolt.coreClock = 2835;`

At 900 mV, 2925 MHz passed on Windows and 2970 MHz reset the driver.

To return to stock: `sudo gpu-undervolt reset`. It leaves the marker
`/run/gpu-undervolt/manual-reset`, stops the verifier and lactd and resets the card as
above. While the marker exists, lactd and the resume check don't start, so the card stays
stock through suspend until the next boot or switch, which clears it. `sudo gpu-undervolt
reapply` removes the marker and restarts lactd and the check. To turn the undervolt off
for good, set `gpuUndervolt.enable = false;`.

## Memory offset

NVML's memory offset range on this card is −2000 to +6000 MHz, where Afterburner's
stops at +3000, which suggests NVML counts twice Afterburner's units. That isn't
measured, so the offset starts at 0 and is set in supervised steps, each a commit that
Tohru lands.

LACT writes the offset to P0 only. Driver 615.78.08 then reports it in every P-state
(P0, P1, P3, P5 and P8 all read +500 after the first step), so the check expects it in
all of them. Whether the memory clock really rises outside P0 is what step 3 measures.


1. Set `gpuUndervolt.memoryOffset = 500;`.
2. After the switch, check `systemctl status gpu-undervolt-verify` passed and
   `gpu-undervolt show | sed -n 3p` reads +500 in every P-state.
3. Run a load that reaches P0 and read the memory clock:
   `nvidia-smi --query-gpu=pstate,clocks.mem --format=csv -lms 500`. Stock P0 is 14001 MHz.
   Note the increase Δ. If the load only reaches P1 (13801 MHz stock), note whether its
   clock rose too.
4. Δ = 250 MHz means NVML counts twice Afterburner's units; Δ = 500 means the same units.
   The value matching Afterburner's +3000 is `500 × 3000 / Δ`: 6000 or 3000.
5. Set that value, confirm the P0 clock is 14001 + 3000 = 17001 MHz under load, then run
   memtest_vulkan (below). Afterburner's fallback +2500 is `500 × 2500 / Δ`.

## Checking it

Reading needs no root, except `reset`. `gpu-undervolt show` prints the power limit,
NVML's core and memory offsets per P-state, the helper's recorded clock lock, the live core voltage and
every curve point with its factory clock and offset.

After a switch or boot:

```sh
systemctl status lactd gpu-undervolt-verify
journalctl -b -u lactd -u gpu-undervolt-verify   # verify ends with "undervolt applied: ..."
gpu-undervolt show | head -5
gpu-undervolt show | awk '$2==895 || $2==900 || $2==1000 || $2==1240'
```

Expected: power limit 575 W, core lock `[180, 2895]`, and the offsets as configured:
+390 at 895 mV, +893 at 900 mV and `coreClock` − factory above. The MHz column is the
clock the driver derives from them, not factory plus offset. On driver 615.78.08 it reads
2497 MHz at 895 mV, where 1920 + 390 would be 2310: the driver raises that point to
390 MHz under its neighbour, apparently limiting the step between adjacent points. 900
and 910 mV read 2887, a bin under 2895, and the points from 915 mV up 2895. The check
compares the offsets, which read back exactly.

The voltage has to be checked under load, with a game or the benchmark below running:

```sh
nvidia-smi --query-gpu=pstate,clocks.gr,clocks.mem,power.draw,temperature.gpu,clocks_event_reasons.active --format=csv -lms 500
watch -n 1 'gpu-undervolt show | sed -n 5p'   # core voltage
lact cli stats
```

Expected: the core at or just below 2895 MHz and the voltage at or below 900 mV. A
voltage above 900 mV at 2895 MHz means the driver isn't settling on the 900 mV point,
and the undervolt isn't doing what it did on Windows.

## Validating stability

Run each from the agent sandbox under an exclusive reservation, or on the host with
nothing else on the GPU, and afterwards check `journalctl -k -b | grep -i xid`:

1. Core: `NIXPKGS_ALLOW_UNFREE=1 gpu-run --exclusive --name "superposition undervolt" -- nix run --impure 'nixpkgs#unigine-superposition'`
   on a display (`sandbox-display up` first in a sandbox), 4K Optimized, looped for
   20 minutes, watching the voltage as above.
2. Compare with stock: `sudo gpu-undervolt reset`, run the same benchmark, then
   `sudo gpu-undervolt reapply`. Expect the score within about
   2%, 70–80 W less power and 4–5 °C less.
3. Games: play the games that stress the card for an hour each, with `gpu-game` when
   launched from a sandbox. A driver reset, a crash or artifacts means the next fallback.
4. Memory, once it has an offset:
   `gpu-run --exclusive --name "memtest_vulkan undervolt" -- nix run 'nixpkgs#memtest_vulkan'`
   for 10 minutes, watching `clocks.mem`. Expect 0 errors.

## After a driver or VBIOS change

Check that `gpu-undervolt-verify` passed and `gpu-undervolt show` still shows 900 mV at
2895 MHz. A moved voltage fails the check, which leaves the card stock, and lactd logs
`Voltage is immutable`. If the factory curve moved, run `gpu-undervolt factory` with the
card idle and cool, and replace the table in `gpu-undervolt.nix` with its output. It
prints the factory clocks, without LACT's offsets.
