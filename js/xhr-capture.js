(function (window) {
    'use strict';

    function getCurrentTimestamp() {
        return window.performance.now();
    }

    function isUrlAllowed(url) {
        var value = String(url || '');
        if (!value || value.indexOf('blocked-url') !== -1) {
            return false;
        }
        return true;
    }

    function prepareNetworkUrl(url) {
        try {
            var parsed = new URL(String(url), window.location.href);
            return parsed.pathname + parsed.search;
        } catch (e) {
            return String(url || '');
        }
    }

    function getResourceDuration(entry) {
        return Math.max(0, entry.duration || 0);
    }

    function getResourceStatus(entry) {
        return typeof entry.responseStatus === 'number' ? entry.responseStatus : 0;
    }

    function recordingTimeFromPerformanceEntry(entry) {
        return entry.startTime || 0;
    }

    function responseHeadersFromPerformanceEntry(entry) {
        if (entry && entry.responseHeaders) {
            return entry.responseHeaders;
        }
        return undefined;
    }

    // Status 0 means the request never got an HTTP response.
    function isFailedHttpStatus(status) {
        return status === 0;
    }

    function isSuccessfulHttpStatus(status) {
        return !status || status < 400;
    }

    function resolveHttpStatus(status) {
        return typeof status === 'number' ? status : 0;
    }

    function emitXhrResult(onEvent, payload, failed, ok, resolvedStatus, responseHeaders) {
        if (failed) {
            onEvent({
                phase: 'error',
                t: payload.t,
                m: payload.m,
                u: payload.u,
                st: 0,
                err: 'Network request failed',
                du: payload.du,
            });
            return;
        }
        onEvent({
            phase: 'complete',
            t: payload.t,
            m: payload.m,
            u: payload.u,
            st: resolvedStatus,
            ok: ok,
            du: payload.du,
            rs: responseHeaders ? { h: responseHeaders } : undefined,
        });
    }

    var seenXhrResourceKeys = {};

    function emitResourceEntries(entries, startedAt, onEvent) {
        for (var i = 0; i < entries.length; i++) {
            try {
                var entry = entries[i];
                if (entry.initiatorType !== 'xmlhttprequest') {
                    continue;
                }
                // Skip resources that finished before observation started.
                if (entry.responseEnd < startedAt) {
                    continue;
                }
                if (!isUrlAllowed(entry.name)) {
                    continue;
                }

                var resourceKey = entry.name + '|' + entry.startTime;
                if (seenXhrResourceKeys[resourceKey]) {
                    continue;
                }
                seenXhrResourceKeys[resourceKey] = true;

                var status = getResourceStatus(entry);
                emitXhrResult(
                    onEvent,
                    {
                        t: recordingTimeFromPerformanceEntry(entry),
                        m: '',
                        u: prepareNetworkUrl(entry.name),
                        du: getResourceDuration(entry),
                    },
                    isFailedHttpStatus(status),
                    isSuccessfulHttpStatus(status),
                    resolveHttpStatus(status),
                    responseHeadersFromPerformanceEntry(entry)
                );
            } catch (e) {
                // Ignore per-entry capture failures so one bad entry cannot stop later ones.
            }
        }
    }

    function observeXhrResources(onEvent) {
        if (typeof PerformanceObserver === 'undefined') {
            return false;
        }

        var startedAt = performance.now();
        try {
            var observer = new PerformanceObserver(function (list) {
                emitResourceEntries(list.getEntries(), startedAt, onEvent);
            });
            try {
                observer.observe({ type: 'resource', buffered: true });
            } catch (e) {
                try {
                    observer.observe({ entryTypes: ['resource'] });
                    emitResourceEntries(performance.getEntriesByType('resource'), startedAt, onEvent);
                } catch (e2) {
                    return false;
                }
            }
            window.addEventListener('beforeunload', function () {
                observer.disconnect();
            });
            return true;
        } catch (e) {
            return false;
        }
    }

    // No PerformanceObserver: wrap the constructor and listen on each instance.
    // Instance open is stored only to recover URL/method; prototype send stays native.
    function listenXhrInstances(onEvent) {
        var NativeXMLHttpRequest = window.XMLHttpRequest;
        function WrappedXMLHttpRequest() {
            var xhr = new NativeXMLHttpRequest();
            try {
                var originalOpen = xhr.open;
                xhr.open = function (method, url) {
                    var target = this;
                    try {
                        target._nlsMethod = String(method || 'GET');
                        target._nlsUrl = String(url);
                        target._nlsStart = getCurrentTimestamp();
                    } catch (e) {
                        // Ignore metadata capture failures.
                    }
                    return originalOpen.apply(target, arguments);
                };

                xhr.addEventListener('loadend', function () {
                    try {
                        var requestUrl = xhr.responseURL || xhr._nlsUrl || '';
                        if (!requestUrl || !isUrlAllowed(requestUrl)) {
                            return;
                        }
                        var status = xhr.status || 0;
                        var finishedAt = getCurrentTimestamp();
                        emitXhrResult(
                            onEvent,
                            {
                                t: 0,
                                m: String(xhr._nlsMethod || '').toUpperCase(),
                                u: prepareNetworkUrl(requestUrl),
                                du: Math.max(0, finishedAt - (xhr._nlsStart || finishedAt)),
                            },
                            isFailedHttpStatus(status),
                            status < 400,
                            status
                        );
                    } catch (e) {
                        // Ignore completion capture failures.
                    }
                });
            } catch (e) {
                // Keep native XHR usable if listener setup fails.
            }
            return xhr;
        }

        WrappedXMLHttpRequest.prototype = NativeXMLHttpRequest.prototype;
        var nativeStatics = NativeXMLHttpRequest;
        var wrappedStatics = WrappedXMLHttpRequest;
        for (var key in nativeStatics) {
            if (Object.prototype.hasOwnProperty.call(nativeStatics, key)) {
                try {
                    wrappedStatics[key] = nativeStatics[key];
                } catch (e) {
                    // Skip non-writable static fields.
                }
            }
        }
        wrappedStatics.UNSENT = NativeXMLHttpRequest.UNSENT;
        wrappedStatics.OPENED = NativeXMLHttpRequest.OPENED;
        wrappedStatics.HEADERS_RECEIVED = NativeXMLHttpRequest.HEADERS_RECEIVED;
        wrappedStatics.LOADING = NativeXMLHttpRequest.LOADING;
        wrappedStatics.DONE = NativeXMLHttpRequest.DONE;

        window.XMLHttpRequest = WrappedXMLHttpRequest;
    }

    var captureStarted = false;

    function startXhrCapture(onEvent) {
        if (captureStarted) {
            return;
        }
        captureStarted = true;

        if (observeXhrResources(onEvent)) {
            return;
        }
        listenXhrInstances(onEvent);
    }

    window.XhrCapture = {
        emitXhrResult: emitXhrResult,
        emitResourceEntries: emitResourceEntries,
        observeXhrResources: observeXhrResources,
        listenXhrInstances: listenXhrInstances,
        startXhrCapture: startXhrCapture,
        isFailedHttpStatus: isFailedHttpStatus,
        isSuccessfulHttpStatus: isSuccessfulHttpStatus,
        resolveHttpStatus: resolveHttpStatus,
        isUrlAllowed: isUrlAllowed,
    };
})(window);
