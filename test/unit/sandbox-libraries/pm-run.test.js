describe('sandbox library - pm.run', function () {
    this.timeout(1000 * 60);
    var Sandbox = require('../../../'),
        context;

    beforeEach(function (done) {
        Sandbox.createContext({}, function (err, ctx) {
            context = ctx;
            done(err);
        });
    });

    afterEach(function () {
        context.dispose();
        context = null;
    });

    // runs `code` as a run script and sends each event once the previous one is handled
    function run (code, events, options, done) {
        var id = 'run-script',
            sent = 0,
            commands = [],
            assertions = [],
            errors = [],
            next = function () {
                var event = events[sent++];

                event && context.dispatch('execution.run.event.' + id, event[0], event[1], event[2]);
            };

        context.on('execution.run.command.' + id, function (cursor, name, payload) {
            commands.push([name, payload]);
            name === 'handled' && next();
        });
        context.on('execution.assertion', function (cursor, results) {
            assertions = assertions.concat(results);
        });
        context.on('execution.error', function (cursor, err) {
            errors.push(err.message);
        });

        context.execute(code, Object.assign({ id: id, runScript: {} }, options), function (err, execution) {
            done(err, { commands, assertions, errors, execution });
        });

        // let the top level register its handlers first
        setTimeout(next, 50);
    }

    it('should not be available outside a run script', function (done) {
        context.execute(`
            pm.test('no pm.run', function () {
                pm.expect(pm.run).to.be.undefined;
            });
        `, {}, function (err) {
            done(err);
        });

        context.on('execution.assertion', function (cursor, results) {
            expect(results[0]).to.include({ passed: true });
        });
    });

    it('should keep the execution open until end and run every handler', function (done) {
        run(`
            pm.run.on('start', function (m, info) {
                pm.test('start', function () {
                    pm.expect(m).to.be.null;
                    pm.expect(info.vus).to.equal(5);
                });
            });
            pm.run.on('tick', function (m) {
                pm.test('tick sees m', function () {
                    pm.expect(m.responseTime.p95).to.equal(pm.run.metrics.responseTime.p95);
                });
            });
            pm.run.on('end', async function (m, info) {
                await new Promise(function (resolve) { setTimeout(resolve, 10); });
                pm.test('end', function () {
                    pm.expect(info.reason).to.equal('completed');
                    pm.expect(m.responseTime.p95).to.be.below(500);
                });
            });
        `, [
            ['start', null, { vus: 5 }],
            ['tick', { responseTime: { p95: 100 } }],
            ['tick', { responseTime: { p95: 200 } }],
            ['end', { responseTime: { p95: 300 } }, { reason: 'completed' }]
        ], {}, function (err, res) {
            if (err) { return done(err); }

            expect(res.errors).to.eql([]);
            expect(res.assertions.map(function (a) { return [a.name, a.passed]; })).to.eql([
                ['start', true], ['tick sees m', true], ['tick sees m', true], ['end', true]
            ]);
            expect(res.commands.map(function (c) { return c[1].event; })).to.eql(['start', 'tick', 'tick', 'end']);
            done();
        });
    });

    it('should send stop with its reason', function (done) {
        run(`
            pm.run.on('tick', function (m) {
                m.errorRate > 20 && pm.run.stop('error rate above 20%');
            });
        `, [['tick', { errorRate: 25 }], ['end', { errorRate: 25 }, { reason: 'stopped' }]], {}, function (err, res) {
            if (err) { return done(err); }

            expect(res.commands[0]).to.eql(['stop', { reason: 'error rate above 20%' }]);
            done();
        });
    });

    it('should report a handler error and keep the execution open', function (done) {
        run(`
            pm.run.on('tick', function () { throw new Error('boom'); });
            pm.run.on('end', function () { pm.test('end ran', function () {}); });
        `, [['tick', {}], ['end', {}, { reason: 'completed' }]], {}, function (err, res) {
            if (err) { return done(err); }

            expect(res.errors).to.eql(['boom']);
            expect(res.assertions.map(function (a) { return a.name; })).to.eql(['end ran']);
            done();
        });
    });

    it('should cut off an async handler after handlerTimeout and still handle the event', function (done) {
        run(`
            pm.run.on('tick', function () { return new Promise(function () {}); });
        `, [['tick', {}], ['end', {}, { reason: 'completed' }]], { runScript: { handlerTimeout: 50 } },
        function (err, res) {
            if (err) { return done(err); }

            expect(res.errors).to.eql(['pm.run: "tick" handler did not finish within 50 ms']);
            expect(res.commands.map(function (c) { return c[1].event; })).to.eql(['tick', 'end']);
            done();
        });
    });

    it('should complete on end even if the script left an interval running', function (done) {
        run(`
            setInterval(function () {}, 5);
            pm.run.on('end', function () {});
        `, [['end', {}, { reason: 'completed' }]], {}, done);
    });

    it('should reject unknown events', function (done) {
        context.on('execution.error', function (cursor, err) {
            expect(err.message).to.equal('pm.run.on: unknown event "tock", expected one of start,tick,end');
        });

        context.execute(`pm.run.on('tock', function () {});`, { runScript: {} }, function (err) {
            expect(err).to.have.property('message').that.includes('unknown event');
            done();
        });
    });
});
