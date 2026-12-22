const LOAD = 0x20
const IF_EQUAL = 0x15
const IF_AT_LEAST = 0x35
const RETURN = 0x06

const ALLOW = 0x7fff0000
const REFUSE = 0x00050000
const EPERM = 1
const EAFNOSUPPORT = 97

const NUMBER = 0
const ARCHITECTURE = 4
const FIRST_ARGUMENT = 16

// It opens sockets without the socket call, so past the list of families.
const IO_URING_SETUP = 425

type Machine = { architecture: number; socket: number; refused: number[] }

const MACHINES: Record<string, Machine> = {
    x64: {
        architecture: 0xc000003e,
        socket: 41,
        refused: [248, 249, 250, IO_URING_SETUP],
    },
    arm64: {
        architecture: 0xc00000b7,
        socket: 198,
        refused: [217, 218, 219, IO_URING_SETUP],
    },
}

// unix, inet, inet6, netlink, packet: every other family (vsock above all) can leave the empty network.
const FAMILIES = [1, 2, 10, 16, 17]

const X32 = 0x40000000

type Step = [code: number, value: number, yes?: number, no?: number]

// A seccomp program: what namespaces do not separate, the keys of the session and the odd socket families.
export function syscallFilter(arch: string): Uint8Array | null {
    const machine = MACHINES[arch]
    if (!machine) return null
    const steps: Step[] = [
        [LOAD, ARCHITECTURE],
        [IF_EQUAL, machine.architecture, 1, 0],
        [RETURN, REFUSE | EPERM],
        [LOAD, NUMBER],
        [IF_AT_LEAST, X32, 0, 1],
        [RETURN, REFUSE | EPERM],
        ...machine.refused.flatMap((call): Step[] => [
            [IF_EQUAL, call, 0, 1],
            [RETURN, REFUSE | EPERM],
        ]),
        [IF_EQUAL, machine.socket, 1, 0],
        [RETURN, ALLOW],
        [LOAD, FIRST_ARGUMENT],
        ...FAMILIES.flatMap((family): Step[] => [
            [IF_EQUAL, family, 0, 1],
            [RETURN, ALLOW],
        ]),
        [RETURN, REFUSE | EAFNOSUPPORT],
    ]
    const bytes = new DataView(new ArrayBuffer(steps.length * 8))
    for (const [at, [code, value, yes = 0, no = 0]] of steps.entries()) {
        bytes.setUint16(at * 8, code, true)
        bytes.setUint8(at * 8 + 2, yes)
        bytes.setUint8(at * 8 + 3, no)
        bytes.setUint32(at * 8 + 4, value >>> 0, true)
    }
    return new Uint8Array(bytes.buffer)
}
