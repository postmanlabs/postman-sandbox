const EXECUTION_RUN_EVENT_BASE = 'execution.run.event.',
    EXECUTION_RUN_COMMAND_BASE = 'execution.run.command.';

/**
 * Metrics for one span of a run. A value is null when there were no requests to measure.
 *
 * @typedef {Object} RunWindowMetrics
 * @property {Object} responseTime - response times, in ms
 * @property {Number} responseTime.average - mean
 * @property {Number} responseTime.p90 - 90th percentile
 * @property {Number} responseTime.p95 - 95th percentile
 * @property {Number} responseTime.p99 - 99th percentile
 * @property {Number} throughput - requests per second
 * @property {Number} errorRate - % of requests that failed to complete (connection, timeout or script errors)
 * @property {Object} testFailures - request test failures
 * @property {Number} testFailures.percentage - % of requests with at least one failed test
 */

/**
 * Metrics a `tick` or `end` event carries: the run so far, its request count, and `window`, the last tick
 * interval alone (on `end`, the run's last 10 seconds).
 *
 * @typedef {Object} RunMetrics
 * @property {Object} responseTime - response times, in ms
 * @property {Number} responseTime.average - mean
 * @property {Number} responseTime.p90 - 90th percentile
 * @property {Number} responseTime.p95 - 95th percentile
 * @property {Number} responseTime.p99 - 99th percentile
 * @property {Number} throughput - requests per second
 * @property {Number} errorRate - % of requests that failed to complete (connection, timeout or script errors)
 * @property {Object} testFailures - request test failures
 * @property {Number} testFailures.percentage - % of requests with at least one failed test
 * @property {Number} requests - requests so far
 * @property {RunWindowMetrics} window - the same metrics for the last tick interval only
 */

/**
 * Keeps a run-script execution open for the length of a run. The host sends run events
 * `(name, metrics, info)` on `execution.run.event.<id>` and receives `(cursor, command, payload)`
 * on `execution.run.command.<id>`: `stop` from `pm.<namespace>.stop()` and `handled` once every handler
 * for an event has settled. The execution completes after the `end` handlers settle. The host names the
 * namespace, its events and whether it can stop, so one run type's script can't use another's API.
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
    #metrics = null;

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

    #command (name, payload) {
        this.#bridge.dispatch(this.#commandName, this.#cursor, name, payload);
    }

    // A sync infinite loop can't be cut off here; the host owns that limit and kills the VM.
    #settle (name, result) {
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
    }

    async #dispatch (name, metrics, info) {
        metrics && (this.#metrics = metrics);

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
    }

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
            },

            /**
             * The metrics from the latest `tick` or `end`, or null before the first tick.
             *
             * @instance
             * @type {RunMetrics}
             */
            get metrics () {
                return self.#metrics;
            }
        };
    }

    dispose () {
        this.#bridge.off(this.#eventName, this.#listener);
    }
}

module.exports = RunScript;
