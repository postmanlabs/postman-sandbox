describe('sandbox library - run script namespace', function () {
    this.timeout(1000 * 60);
    var Sandbox = require('../../../'),
        PERF = { namespace: 'performance', events: ['start', 'tick', 'end'], stop: true },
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

        // the first event goes out once the top level has run
        context.on('execution.run.command.' + id, function (cursor, name, payload) {
            name !== 'loaded' && commands.push([name, payload]);
            (name === 'handled' || name === 'loaded') && next();
        });
        context.on('execution.assertion', function (cursor, results) {
            assertions = assertions.concat(results);
        });
        context.on('execution.error', function (cursor, err) {
            errors.push(err.message);
        });

        context.execute(code, Object.assign({ id: id, runScript: PERF }, options), function (err, execution) {
            done(err, { commands, assertions, errors, execution });
        });

    }

    it('should not be available outside a run script', function (done) {
        context.execute(`
            pm.test('no run namespace', function () {
                pm.expect(pm.performance).to.be.undefined;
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
            pm.performance.on('start', function (m, info) {
                pm.test('start', function () {
                    pm.expect(m).to.be.null;
                    pm.expect(info.vus).to.equal(5);
                });
            });
            pm.performance.on('tick', function (m) {
                pm.test('tick sees m', function () {
                    pm.expect(m.responseTime.p95).to.be.above(0);
                });
            });
            pm.performance.on('end', async function (m, info) {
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
            pm.performance.on('tick', function (m) {
                m.errorRate > 20 && pm.performance.stop('error rate above 20%');
            });
        `, [['tick', { errorRate: 25 }], ['end', { errorRate: 25 }, { reason: 'stopped' }]], {}, function (err, res) {
            if (err) { return done(err); }

            expect(res.commands[0]).to.eql(['stop', { reason: 'error rate above 20%' }]);
            done();
        });
    });

    it('should report a handler error and keep the execution open', function (done) {
        run(`
            pm.performance.on('tick', function () { throw new Error('boom'); });
            pm.performance.on('end', function () { pm.test('end ran', function () {}); });
        `, [['tick', {}], ['end', {}, { reason: 'completed' }]], {}, function (err, res) {
            if (err) { return done(err); }

            expect(res.errors).to.eql(['boom']);
            expect(res.assertions.map(function (a) { return a.name; })).to.eql(['end ran']);
            done();
        });
    });

    it('should cut off an async handler after handlerTimeout and still handle the event', function (done) {
        run(`
            pm.performance.on('tick', function () { return new Promise(function () {}); });
        `, [['tick', {}], ['end', {}, { reason: 'completed' }]], { runScript: Object.assign({ handlerTimeout: 50 }, PERF) },
        function (err, res) {
            if (err) { return done(err); }

            expect(res.errors).to.eql(['pm.performance: "tick" handler did not finish within 50 ms']);
            expect(res.commands.map(function (c) { return c[1].event; })).to.eql(['tick', 'end']);
            done();
        });
    });

    it('should complete on end even if the script left an interval running', function (done) {
        run(`
            setInterval(function () {}, 5);
            pm.performance.on('end', function () {});
        `, [['end', {}, { reason: 'completed' }]], {}, done);
    });

    it('should send loaded after the top level and its errors', function (done) {
        var seen = [];

        context.on('execution.error', function (cursor, err) { seen.push('error: ' + err.message); });
        context.on('execution.run.command.run-script', function (cursor, name) {
            seen.push(name);
            name === 'loaded' && context.dispatch('execution.run.event.run-script', 'end', {}, { reason: 'completed' });
        });

        context.execute(`
            pm.performance.on('end', function () {});
            await new Promise(function (resolve) { setTimeout(resolve, 20); });
            throw new Error('late top-level error');
        `, { id: 'run-script', runScript: PERF }, function () {
            expect(seen.slice(0, 2)).to.eql(['error: late top-level error', 'loaded']);
            done();
        });
    });

    it('should reject unknown events', function (done) {
        context.on('execution.error', function (cursor, err) {
            expect(err.message).to.equal('pm.performance.on: unknown event "tock", expected one of start, tick, end');
        });

        context.execute(`pm.performance.on('tock', function () {});`, { runScript: PERF }, function (err) {
            expect(err).to.have.property('message').that.includes('unknown event');
            done();
        });
    });

    it('should expose only the namespace the host names, with its events', function (done) {
        var errors = [];

        context.on('execution.error', function (cursor, err) { errors.push(err.message); });
        context.on('execution.assertion', function (cursor, results) {
            expect(results[0]).to.include({ name: 'only collectionRun', passed: true });
        });

        context.execute(`
            pm.test('only collectionRun', function () {
                pm.expect(pm.collectionRun).to.be.an('object');
                pm.expect(pm.performance).to.be.undefined;
                pm.expect(pm.run).to.be.undefined;
            });
            pm.collectionRun.on('tick', function () {});
        `, { runScript: { namespace: 'collectionRun', events: ['start', 'end'] } }, function () {
            expect(errors).to.eql(['pm.collectionRun.on: unknown event "tick", expected one of start, end']);
            done();
        });
    });

    it('should refuse stop when the host does not allow it', function (done) {
        context.on('execution.error', function (cursor, err) {
            expect(err.message).to.equal('pm.collectionRun.stop: this run can\'t be stopped from a run script');
        });

        context.execute(`pm.collectionRun.stop('no');`,
            { runScript: { namespace: 'collectionRun', events: ['start', 'end'] } }, function (err) {
                expect(err).to.have.property('message').that.includes('stop');
                done();
            });
    });

    it('should give no metrics getter, only m in the handler', function (done) {
        context.on('execution.assertion', function (cursor, results) {
            expect(results[0]).to.include({ name: 'no metrics', passed: true });
        });

        context.execute(`
            pm.test('no metrics', function () { pm.expect(pm.performance.metrics).to.be.undefined; });
        `, { runScript: PERF }, done);
    });

    it('should disable the APIs a run script never gets, whatever the host passes', function (done) {
        var results = [];

        context.on('execution.assertion', function (cursor, assertions) {
            results = results.concat(assertions);
        });

        context.execute(`
            pm.test('no request, cookies, secrets or data APIs', function () {
                ['sendRequest', 'execution', 'cookies', 'vault', 'datasets', 'visualizer', 'require']
                    .forEach(function (name) { pm.expect(pm[name], name).to.be.undefined; });
            });
            pm.test('no global require', function () { pm.expect(typeof require).to.equal('undefined'); });
            pm.test('no legacy APIs', function () {
                pm.expect(typeof postman).to.equal('undefined');
                pm.expect(typeof tests).to.equal('undefined');
                pm.expect(typeof responseBody).to.equal('undefined');
            });
        `, { runScript: PERF, disableLegacyAPIs: false }, function (err) {
            if (err) { return done(err); }

            expect(results.map(function (a) { return [a.name, a.passed, a.error ? a.error.message : null]; })).to.eql([
                ['no request, cookies, secrets or data APIs', true, null],
                ['no global require', true, null],
                ['no legacy APIs', true, null]
            ]);
            done();
        });
    });

    it('should leave the APIs alone outside a run script', function (done) {
        context.on('execution.assertion', function (cursor, results) {
            expect(results[0]).to.include({ name: 'apis', passed: true });
        });

        context.execute(`
            pm.test('apis', function () {
                pm.expect(pm.sendRequest).to.be.a('function');
                pm.expect(pm.cookies).to.be.an('object');
                pm.expect(typeof require).to.equal('function');
            });
        `, {}, done);
    });

    it('should never replace an existing pm API', function (done) {
        context.on('execution.assertion', function (cursor, results) {
            expect(results[0]).to.include({ passed: true });
        });

        context.execute(`
            pm.test('pm.info untouched', function () { pm.expect(pm.info.on).to.be.undefined; });
        `, { runScript: { namespace: 'info', events: ['end'] } }, done);
    });
});
