const EXECUTION_RUN_EVENT_BASE = 'execution.run.event.',
    EXECUTION_RUN_COMMAND_BASE = 'execution.run.command.',

    // A run script reads run events and reports results; it has no request, cookies or secrets to work with.
    DISABLED_APIS = ['sendRequest', 'execution', 'cookies', 'vault', 'datasets', 'visualizer', 'require'];

/**
 * Keeps a run-script execution open for the length of a run. The host sends run events
 * `(name, metrics, info)` on `execution.run.event.<id>` and receives `(cursor, command, payload)`
 * on `execution.run.command.<id>`: `loaded` once the top level has run, `stop` from `pm.<namespace>.stop()`
 * and `handled` once every handler for an event has settled. The execution completes after the `end` handlers
 * settle. The host names the namespace, its events and whether it can stop, so one run type's script can't use
 * another's API.
 */
class RunScript {
    #bridge;
    #timers;
    #cursor;
    #onError;
    #handlerTimeout;
    #namespace;
    #events;
    #canStop;
    #eventName;
    #commandName;
    #listener;
    #handlers = {};
    #handle;

    /**
     * @param {String} id - execution id
     * @param {Object} bridge - uvm bridge
     * @param {Object} timers - the execution's timers
     * @param {Object} cursor - the execution cursor, sent back with every command
     * @param {Function} onError - reports a handler error without ending the execution
     * @param {Object} options -
     * @param {String} options.namespace - the `pm` property the interface is exposed as
     * @param {String[]} options.events - events `on` accepts
     * @param {Boolean} [options.stop] - whether the interface has `stop`
     * @param {Number} [options.handlerTimeout] - ms an async handler may take before it is reported and skipped
     */
    constructor (id, bridge, timers, cursor, onError, options) {
        this.#bridge = bridge;
        this.#timers = timers;
        this.#cursor = cursor;
        this.#onError = onError;
        this.#handlerTimeout = options.handlerTimeout;
        this.#namespace = options.namespace;
        this.#events = options.events || [];
        this.#canStop = Boolean(options.stop);
        this.#eventName = EXECUTION_RUN_EVENT_BASE + id;
        this.#commandName = EXECUTION_RUN_COMMAND_BASE + id;
        this.#listener = (name, metrics, info) => { this.#dispatch(name, metrics, info); };

        this.#bridge.on(this.#eventName, this.#listener);
    }

    #command = (name, payload) => {
        this.#bridge.dispatch(this.#commandName, this.#cursor, name, payload);
    };

    // A sync infinite loop can't be cut off here; the host owns that limit and kills the VM.
    #settle = (name, result) => {
        if (!(result && typeof result.then === 'function') || !this.#handlerTimeout) {
            return result;
        }

        return new Promise((resolve, reject) => {
            const timer = this.#timers.wrapped.setTimeout(() => {
                reject(new Error(`pm.${this.#namespace}: "${name}" handler did not finish within ` +
                    `${this.#handlerTimeout} ms`));
            }, this.#handlerTimeout);

            result.then((value) => {
                this.#timers.wrapped.clearTimeout(timer);
                resolve(value);
            }, (err) => {
                this.#timers.wrapped.clearTimeout(timer);
                reject(err);
            });
        });
    };

    #dispatch = async (name, metrics, info) => {
        for (const handler of (this.#handlers[name] || []).slice()) {
            // eslint-disable-next-line no-await-in-loop -- handlers run one at a time, in registration order
            try { await this.#settle(name, handler(metrics, info)); }
            catch (err) { this.#onError(err); }
        }

        this.#command('handled', { event: name });

        // end closes the execution even if the script left timers running
        if (name === 'end' && this.#handle) {
            this.#handle = null;
            this.#timers.terminate(null);
        }
    };

    /**
     * Tells the host the top level has run and its errors have been sent, so it can start sending events.
     */
    loaded = () => {
        this.#command('loaded', {});
    };

    /**
     * The `pm` property the interface is exposed as.
     *
     * @type {String}
     */
    get namespace () {
        return this.#namespace;
    }

    /**
     * @returns {Run} the `pm.<namespace>` interface
     */
    getInterface () {
        const self = this,
            prefix = `pm.${self.#namespace}`;

        /**
         * Run-level events and controls. Only available in a run script, as the namespace the host names.
         *
         * @interface Run
         */
        return /** @lends Run */ {
            /**
             * Registers a handler for a run event, one of the events the host allows. `end` always fires,
             * with the final metrics and `info.reason`.
             *
             * @instance
             * @param {String} event - an event the host allows, such as `start`, `tick` or `end`
             * @param {Function} handler - called with `(metrics, info)`; may return a promise
             * @returns {Run} - chainable
             */
            on (event, handler) {
                if (!self.#events.includes(event)) {
                    throw new TypeError(`${prefix}.on: unknown event "${event}", expected one of ` +
                        self.#events.join(', '));
                }

                if (typeof handler !== 'function') {
                    throw new TypeError(`${prefix}.on: handler must be a function`);
                }

                (self.#handlers[event] || (self.#handlers[event] = [])).push(handler);

                // a pending event handle keeps the execution open until `end`
                !self.#handle && (self.#handle = self.#timers.setEvent(() => { /* closed by end */ }));

                return this;
            },

            /**
             * Asks the runner to stop the run. `end` still fires, with `info.reason` set to `stopped`. Throws
             * when the host doesn't allow stopping this run type.
             *
             * @instance
             * @param {String} [reason] - shown with the stopped run
             */
            stop (reason) {
                if (!self.#canStop) {
                    throw new TypeError(`${prefix}.stop: this run can't be stopped from a run script`);
                }

                self.#command('stop', { reason: reason === undefined ? '' : String(reason) });
            }
        };
    }

    dispose () {
        this.#bridge.off(this.#eventName, this.#listener);
    }
}

/**
 * The `pm` APIs a run script never gets, whatever the host passes.
 *
 * @type {String[]}
 */
RunScript.DISABLED_APIS = DISABLED_APIS;

module.exports = RunScript;
