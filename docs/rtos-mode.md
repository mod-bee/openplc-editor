# RTOS mode

Normally the Baremetal firmware runs everything in one loop: each PLC task, then
Modbus, then the debugger, one after another. If one function block has to wait
(say a network `connect()` to a host that is down), the whole PLC waits with it.

RTOS mode fixes that. On boards whose Arduino core has a real-time operating
system (RTOS), each PLC task runs on a thread of its own, and Modbus, the
debugger, OPC-UA and S7 run on threads of their own too. A block that waits
now holds up only its own task. The task model is the same as OpenPLC
Runtime v4's.

## Which boards

| Boards | RTOS | Most tasks |
|---|---|---|
| Every ESP32 (incl. Arduino Nano ESP32) | FreeRTOS | 8 |
| Pico, Pico W, Pico 2, Pico 2 W (ARM and RISC-V) | FreeRTOS SMP (both cores) | 8 |
| Nano 33 BLE, Nano RP2040 Connect, Giga | Mbed OS | 8 |
| Uno Q, Ventuno Q | Zephyr | 8 |
| STM32 (Blackpill, Nucleo, ...) except the F1 and Cortex-M0/M0+ families | FreeRTOS (installed with the build) | 4 |
| Uno R4 Minima, Uno R4 WiFi | FreeRTOS | 1 |
| Zero, MKR WiFi 1010, MKR Zero, Nano 33 IoT | FreeRTOS (installed with the build) | 2 |

RTOS mode needs more than 30 KB of RAM. Smaller boards always build the single
loop: every AVR, the STM32 F1 (the Blue Pill) and the Cortex-M0/M0+ STM32
families (F0, L0, G0, C0, U0, WB0, WL3).

On the Uno R4 there is room for one task, so a waiting block still holds up the
PLC there. What RTOS mode still gives it: the debugger and Modbus keep
answering, because they run on their own thread.

Tested on hardware: ESP32-S3, ESP32 (Wi-Fi and a W5500), Raspberry Pi Pico, and
the Nano RP2040 Connect's Mbed OS build run on a Pico. The other boards are
compile-tested.

**When the tasks share one thread.** With an older STruC++ release, RTOS mode
can run all of a project's tasks on one PLC thread instead of a thread each.
The tasks still run at their own intervals, and the debugger and Modbus still
have their own thread, but a block that waits holds up every task again, as in
the single loop. The build log says when this happens:

- **Every board but the ESP32** needs a STruC++ with the platform threads hook
  (`STRUCPP_PLATFORM_THREADS`) to give each task its own thread.
- **A global I/O array** (or a global of your own data type mapped to I/O),
  such as eight outputs declared as one variable,
  `outputs AT %QX0.0 : ARRAY[0..7] OF BOOL`, needs a STruC++ with the global
  lock hooks, on every board. Mapping each I/O point to its own variable
  (`out0 AT %QX0.0 : BOOL`, ...) avoids it.

## Turning it on and off

RTOS mode is **on by default** on the boards above. **Board Settings → RTOS
mode** switches it off, and the board builds the classic single loop.

The switch shows whether it is at the **Board default** or **Set for this
board**. **Use the default** hands the choice back. The difference matters when
a project cannot run in RTOS mode (see below): on the default the build quietly
uses the single loop and says why; set by hand, the build stops and tells you.

## Writing a project for it

- **Put blocking blocks in a task of their own, at a lower priority** than the
  task that runs the machine. In IEC, priority 0 is the highest, so "lower
  priority" means a bigger number.
- **Use whole-millisecond intervals.** Tasks are released on the RTOS's 1 ms tick
  (0.1 ms on Zephyr). The task table marks an interval it cannot keep. An
  Interrupt task, which has no interval, runs every 20 ms.
- **Stay within the table's number of tasks.** Each task has its own thread and
  stack (16 KB, or 2 KB on the 32 KB boards). Put programs that belong together
  in the same task.
- **Let only one task write each global.** Each read or write of a global is
  safe from any task. With a STruC++ that has the global lock hooks, so is a
  statement that updates a global from itself (`count := count + 1`); an older
  one can lose such updates. An update spread over several statements is never
  safe: another task can change the global in between.
- **A global block instance is shared, not copied.** With the global lock
  hooks, a TON or other block declared in the resource's globals runs under
  its own lock for the whole call, so a task calling it waits while another
  task is inside it. An older STruC++ does not compile such a call.
- **Keep each network connection and each bus device in one task,** unless the
  library that drives it takes OpenPLC's lock (see the last section). A block
  instance or a socket used from two tasks at once can otherwise get corrupted.
  A DS18B20 (OneWire) pin must be read from one task only.
- **Leave OpenPLC's own serial ports alone:** the debugger's port and, if the
  Modbus server has one, its RS485 port. Anything written to them, even a debug
  `Serial.println`, breaks the frames the debugger or the Modbus master reads.

- **Choose a task's core only when it needs one.** The task table's **Core**
  column is **Auto** by default: the task runs on the PLC core, beside the
  dispatcher, and the services use the other core. On a board with two cores
  (ESP32, ESP32-S3, RP2040/RP2350) a task can be put on a core of its own, for
  example a communications task on the services' core so the machine task does
  not hold it back. Both cores share the flash and PSRAM cache, so a task on the
  other core can slow the machine task a little: measure it (`debug stats`
  shows each task's core). The build refuses a core the board does not have,
  and a project with a task on a core is never built as the single loop.
  The core is written to the program as `TASK t(...) {CORE := n};`, an IEC
  61131-3 §6.2 pragma, so the ST stays IEC.

- **A task that may wait on the network: Stop PLC if stuck = No.** A task
  still in one scan after 10 of its periods (or a first scan past 10 s) is
  stuck, and by default that stops the PLC (ERROR). A communications task whose
  block can wait seconds on a Wi-Fi or TCP connect can be set to **No** in the
  task table's **Stop PLC if stuck** column: it is still watched, and when it is
  stuck the status says so (`task-stuck-running`), the statistics flag it and
  count it, and its skipped releases count as overruns, but the PLC and the
  other tasks keep running. When the PLC is stopped (Stop, or an upload), such a
  task gets at least 10 s to finish its scan, so a stop during a connect ends
  as a normal stop. Leave the machine task on **Yes**.

- **Stack: Default unless a task needs another size.** Every task gets the
  board's own stack size (16 KB on most boards; a board package may set
  another). The **Stack** column gives one task its own size, for example 8 KB
  for a machine task that calls no network block and 16 KB for a communications
  task, so the RAM is not spent where it is not used. The board's range is
  offered (ESP32 4-64 KB, other boards 2-64 KB, a Linux runtime 64 KB-64 MB);
  `debug stats` shows each task's stack beside what it has left. Too small a
  stack crashes the board, so measure before going below the default.

  Both settings are written to the program with the core, as
  `TASK t(...) {CORE := 0, STOP_ON_STUCK := FALSE, STACK := 16384};`; a task on
  the defaults is written as before. They need RTOS mode on a board (the build
  refuses them with RTOS mode off), and a project with either set is never built
  as the single loop.

**Projects written for the single loop.** The single loop runs tasks one after
another, so two tasks updating the same global never interrupt each other. In
RTOS mode they can. Check such globals against the rules above, or switch RTOS
mode off for that board.

## What changes at run time

- **A task that runs past its interval** (an overrun) is skipped at its next
  release, never queued up. Overruns are counted. Timers keep real time.
- **Faults are handled as on the OpenPLC Runtime v4** (its Watchdog System), and
  the debugger's status names each one:
  - a task still in the same scan on 10 of its due ticks (its first scan: after
    10 s) stops the PLC; the stop lands in ERROR, and a start runs it again;
  - a runtime error in a task (array index out of range, NULL reference) ends
    that task: its programs no longer run until the next start, its outputs keep
    their last values, and the other tasks keep running;
  - on every stop each task may finish its scan for 10 of its periods (10 s for
    a first scan) and 2 s more; one that cannot, or a dispatcher that runs no
    frame for max(10 base ticks, 1 s), restarts the board in safe mode: ERROR,
    no program runs, outputs off, the reason shown; a start then restarts it
    normally. A board with no memory that survives a restart stays up in ERROR
    instead.
- **The debugger and Modbus run below the PLC tasks** (on the Pico, on the other
  core), so a task waiting on a block never holds them up. On a single-core
  board, a task that computes non-stop for longer than its interval delays
  their answers until its scan ends; the other PLC tasks keep their timing.
- **The debugger reads** a task's variables between its scans, waiting up to
  100 ms for the current scan to end. A task stuck mid-scan (in a block that
  waits) is read as it stands, so a 64-bit value or a string may show
  half-updated. **Writing or forcing** a stuck task's variable answers *busy*
  until that scan ends. With the global lock hooks, a global is written under
  its own lock and answers *busy* only while a task holds it for more than
  100 ms, such as inside a global block that waits; without them a global can
  always be written.
- **Forced values** hold on inputs and outputs every cycle, over the hardware
  and over Modbus or S7 writes.
- **STOP** switches the outputs off at once, lets every task finish the scan it
  is in, saves retained values, then stops. With *Outputs on STOP / error* set to
  *Hold last value* (device screen), the outputs keep their last values instead,
  in STOP and in ERROR, and the program is re-initialised at the next start.
- **Retained values** in the built-in store are saved in the background by the
  debugger's task, below every PLC task, a few values per pass, about once a
  second; the store then commits them at the Persistent Storage period. (A
  board package with NVRAM may ask for them at the end of every scan frame
  instead, as on runtime v4.) No PLC task ever waits for it.
  Each value is saved whole (read until two reads agree), but values may come
  from consecutive scans. STOP saves the values the program stopped with. A
  program whose retained values do not fit is reported in the status
  (`retain: NOT KEPT ...`), never silently.
- **Modbus remote devices** (the Modbus master) and **the board's HMI screens**
  run in the task OPC-UA and S7 use, below every PLC task. The master's read
  values reach a task at the start of its next scan, and it sends the outputs
  each task's last finished scan left. The HMI reads and writes variables as the
  debugger does: between the owning task's scans, and a write is dropped while
  a task stays stuck mid-scan.
- **The Arduino sketch hook** (`sketch_setup`, `sketch_loop`), when a board
  package uses it, runs in the fastest task: `sketch_setup` before that task's
  first scan (the network is up by then), `sketch_loop` after each of its scans.
  It does not run while the PLC is stopped, and it must not write to the serial
  port the debugger uses.

## When a build uses the single loop instead

On the default setting, a project that cannot run in RTOS mode builds the
single loop, and the build log says why. That happens when:

- the tasks break the rules above (too many, an interval that is not whole
  milliseconds, more distinct priorities than the board has levels);
- the RTOS library could not be installed (for example, offline);
- the firmware does not fit the board's memory, either at link time or once the
  task stacks are counted against the free RAM;
- the RTOS build fails somewhere other than the project's own C/C++ code.

With the switch set by hand, or a task set to a core, each of these stops the
build instead. The one
exception is the free-RAM count, which only warns: the board may then stop at
start-up in ERROR, and the status says what could not be created (a task by
name, a service, the dispatcher).

## Seeing what the board is doing

**Runtime Status** asks the board itself whether it runs RTOS mode (the
firmware on it may be an older build). A board in RTOS mode shows each task's
scan, cycle and latency times, overruns and stack margin, measured since the
screen opened. A task stuck in one scan is named, with how long it has been
stuck. A board running the single loop says so. Firmware older than version
4.2.9 answers the statistics under an older function code, so this screen shows
such a board as running the single loop: upload the project again.

From the command line: `openplc-cli debug stats` (see `docs/CLI.md`).

## For block and library authors: sharing hardware between tasks

In RTOS mode, PLC tasks and the services run at the same time. Most Arduino
drivers (`Wire`, `SPI`, `Serial`, the W5x00 `Ethernet` library, ...) break if
two threads use them at once. So each shared peripheral has a lock, and every
piece of code that uses the peripheral holds its lock while it talks to it.

| Lock | Protects | OpenPLC takes it in |
|---|---|---|
| `openplc_net_lock` | network libraries that drive their chip directly (W5x00 `Ethernet`, `EthernetENC`, `WiFiNINA`, the Uno R4's `WiFiS3`), and any network object shared between tasks | Modbus TCP, OPC-UA, S7, discovery, the Modbus master, the MQTT and Arduino Cloud blocks |
| `openplc_i2c_lock` | `Wire` (every instance) | the Sequent Microsystems card blocks |
| `openplc_spi_lock` | `SPI` (every instance; where the network chip is on SPI, this is also the network lock) | the P1AM blocks |
| `openplc_can_lock` | the CAN controller | the Arduino CAN and STM32 CAN blocks |
| `openplc_serial_lock(port)` | one serial port, with a lock for each port, whatever its kind (`Serial1`, `SoftwareSerial`, a Pico PIO UART, USB serial) | not needed: OpenPLC's own serial ports are reserved for OpenPLC, so no other code shares them |

OpenPLC's own blocks already take these. **Your own C/C++ blocks, sketches and
third-party libraries must take them too** when they use one of these
peripherals. Copy this into your code (the I2C lock shown; the network, SPI and
CAN locks work the same way, and serial ports are below):

```cpp
// OpenPLC's I2C lock. It only exists in RTOS mode; everywhere else the calls
// below are skipped, so the same code builds and runs on every target.
// extern "C": the lock is a plain C function. Leave it out and C++ looks for a
// different name, never finds it, and silently skips the lock.
extern "C" void openplc_i2c_lock(void) __attribute__((weak));
extern "C" void openplc_i2c_unlock(void) __attribute__((weak));

// Holds the I2C lock until the end of the enclosing block.
struct OpenPlcI2cHold {
    OpenPlcI2cHold()  { if (openplc_i2c_lock) openplc_i2c_lock(); }
    ~OpenPlcI2cHold() { if (openplc_i2c_unlock) openplc_i2c_unlock(); }
};

uint8_t read_expander(void)
{
    OpenPlcI2cHold hold;              // released when the function returns
    Wire.beginTransmission(0x20);
    Wire.write(0x09);
    Wire.endTransmission(false);
    Wire.requestFrom(0x20, 1);
    return Wire.read();
}
```

`__attribute__((weak))` means "use this function if the program has one". Only
an RTOS-mode build has the locks, so the same code does the right thing
everywhere:

| Where it runs | Locks present? | What the code above does |
|---|---|---|
| Baremetal, RTOS mode | yes | takes the lock, so two tasks never use the bus at once |
| Baremetal, single loop | no | skips it; everything runs one after another anyway |
| OpenPLC Runtime v4 (Linux) | no | skips it; the library still builds and runs |

Runtime v4 also runs each task on a thread of its own, but it has no OpenPLC
locks. The network is already thread-safe on Linux. A library that shares one
object between tasks there (one MQTT client, say) must protect it itself, for
example with a `std::mutex`.

Rules for holding a lock:

- Hold it only around the driver calls, for a whole exchange (a write and the
  read that answers it), and never while you wait for something else.
- While you hold one lock, do not take another.
- The locks are recursive: code that already holds one can take it again.

### Serial ports: RS485, Modbus RTU, modems

A serial port carries one conversation at a time: the device at the other end
cannot tell two senders apart. So a serial port's lock is held for a whole
exchange: a Modbus RTU or BeeBus request *and* its reply, an AT command to a
GSM modem *and* its answer. Blocks that share a port (in the same task or in
different tasks) then take turns, one exchange each, and tasks using other
ports are never held up.

Each port has its own lock, found by the port object itself, so it works for
every kind of port without OpenPLC knowing your board's ports:

```cpp
// OpenPLC's serial port locks: one per port, found by the port object. They
// only exist in RTOS mode; everywhere else the calls below are skipped.
extern "C" void openplc_serial_lock(void *port) __attribute__((weak));
extern "C" void openplc_serial_unlock(void *port) __attribute__((weak));

// Holds a serial port's lock until the end of the enclosing block.
struct OpenPlcSerialHold {
    void *port;
    explicit OpenPlcSerialHold(void *p) : port(p) { if (openplc_serial_lock) openplc_serial_lock(port); }
    ~OpenPlcSerialHold() { if (openplc_serial_unlock) openplc_serial_unlock(port); }
};

String modem_command(const char *command)
{
    OpenPlcSerialHold hold(&Serial2);   // the command and its answer
    Serial2.println(command);
    return Serial2.readStringUntil('\n');
}
```

- **Pass the port object itself**, `&Serial2`, the same way everywhere. That
  is what identifies the port; a library that only keeps a `Stream &` passes
  `&stream`, which is the same object.
- **A modem (GSM, LTE)** is reached only through its serial port, so that
  port's lock covers everything: AT commands, SMS, and the sockets of a client
  that runs over the modem.
- **An exchange can take seconds** (a slow slave, a modem command). Any other
  task that needs the same port waits that long, so put the blocks that share a
  slow port in the same task, or in a task that can afford to wait.
- **OpenPLC's own ports are not shared.** The debugger's port and the Modbus
  server's RS485 port belong to OpenPLC; use another port for your devices.

**A board HMI panel.** The panel driver in a board package runs in the task
that draws the screens, beside the PLC tasks and the hardware I/O. A panel on a
bus that other code also uses (SPI, I2C) takes that bus's lock around each
transfer, as a block does.

**Network locks and the services.** Where the core's network stack is already
safe from any thread (lwIP on the ESP32 and the Pico W, Mbed OS, Zephyr),
OpenPLC's services do not take the network lock, so a block waiting on a
connection never slows Modbus TCP, OPC-UA or S7 down. The lock still exists
there for objects shared between tasks. With a chip from the table, a block
holding the lock makes Modbus TCP, OPC-UA and S7 wait, and the serial port too
if a Modbus TCP request was being answered when the block took the lock. On the
32 KB boards one lock covers every bus and serial port.

## For maintainers

- How it works inside the firmware: the RTOS section of
  `resources/sources/Baremetal/ARCHITECTURE.md`.
- Firmware code: `Baremetal/plc_rtos.*` (dispatcher, tasks, services,
  statistics, the lock API in `plc_rtos.h`), `Baremetal/plc_os.cpp` and
  `arduino/plc_os.h` (one backend per RTOS), and the RTOS section of
  `arduino/arduino_runtime_glue.cpp` (process image, scan locks).
- Which cores support it: `src/middleware/shared/utils/rtos/support.ts`.
- Adding an RTOS: a `RtosBackend` in `rtos/types.ts`, its entry and core row in
  `support.ts`, its macro in `steps/generate-rtos-config.ts`, its priorities in
  `plc_os.h` and its backend in `plc_os.cpp`.
- Per-task statistics travel as Modbus function code `0x64`, a page of tasks per
  request.
