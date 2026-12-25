export class UserError extends Error {}

export class UsageError extends Error {}

export class ConfigError extends UserError {}

// Said only by a dry run, of what it would have done for real.
export class DryRefusal extends UserError {
    readonly stopped: string
    constructor(stopped: string) {
        super(`This is a dry run, so it stopped before ${stopped}`)
        this.stopped = stopped
    }
}
