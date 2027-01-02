package api

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/nats-io/nats.go/jetstream"
)

// Default cap on a message-range fetch. The UI defaults to a 50-sequence
// window; this only bounds what a hand-edited request can ask for.
const defaultMsgLimit = 500

// receivers says who a message on a subject would reach. The subject goes in
// the query, as one with "/" in it does not survive in a path.
func (a *API) receivers(w http.ResponseWriter, r *http.Request) {
	out, err := a.mgr.Receivers(r.Context(), r.URL.Query().Get("subject"))
	answer(w, out, err)
}

func (a *API) registerStreams(route func(string, http.HandlerFunc)) {
	route("GET /api/streams", a.streams)
	route("POST /api/streams", a.createStream)
	route("PUT /api/streams", a.updateStream)
	route("GET /api/streams/{name}", a.streamInfo)
	route("DELETE /api/streams/{name}", a.deleteStream)
	route("POST /api/streams/{name}/purge", a.purgeStream)
	route("GET /api/streams/{name}/subjects", a.streamSubjects)
	route("GET /api/streams/{name}/messages", a.streamMessages)
	route("GET /api/streams/{name}/messages/{seq}", a.streamMsg)
	route("DELETE /api/streams/{name}/messages/{seq}", a.deleteStreamMsg)
	route("POST /api/streams/{name}/messages/{seq}/resend", a.resendStreamMsg)
	route("GET /api/receivers", a.receivers)
	route("GET /api/problems", a.problems)
	route("GET /api/problems/endless", a.endlessConsumers)
	route("POST /api/streams/{name}/tail", a.startTail)

	// By ID, because every window can have a tail of its own, and two of them
	// can be on the same stream.
	route("DELETE /api/tail/{id}", a.stopTail)

	route("GET /api/streams/{name}/consumers", a.consumers)
	route("POST /api/streams/{name}/consumers", a.createConsumer)
	route("GET /api/streams/{name}/consumers/{consumer}", a.consumerInfo)
	route("PUT /api/streams/{name}/consumers/{consumer}", a.updateConsumer)
	route("DELETE /api/streams/{name}/consumers/{consumer}", a.deleteConsumer)
	route("POST /api/streams/{name}/consumers/{consumer}/pause", a.pauseConsumer)
	route("POST /api/streams/{name}/consumers/{consumer}/resume", a.resumeConsumer)
	route("POST /api/streams/{name}/consumers/{consumer}/reset", a.resetConsumer)
}

// ============================================================================
// STREAMS
// ============================================================================

func (a *API) streams(w http.ResponseWriter, r *http.Request) {
	list, err := a.mgr.Streams(r.Context())
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (a *API) streamInfo(w http.ResponseWriter, r *http.Request) {
	info, err := a.mgr.StreamInfo(r.Context(), r.PathValue("name"))
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, info)
}

func (a *API) streamSubjects(w http.ResponseWriter, r *http.Request) {
	list, err := a.mgr.StreamSubjects(r.Context(), r.PathValue("name"), r.URL.Query().Get("filter"))
	answer(w, list, err)
}

func (a *API) createStream(w http.ResponseWriter, r *http.Request) {
	var cfg jetstream.StreamConfig
	if !decodeConfig(w, r, &cfg) {
		return
	}
	if cfg.Name == "" {
		fail(w, errors.New("a stream name is required"))
		return
	}
	if err := a.mgr.CreateStream(r.Context(), cfg); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *API) updateStream(w http.ResponseWriter, r *http.Request) {
	var cfg jetstream.StreamConfig
	if !decodeConfig(w, r, &cfg) {
		return
	}
	if cfg.Name == "" {
		fail(w, errors.New("a stream name is required"))
		return
	}
	if err := a.mgr.UpdateStream(r.Context(), cfg); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *API) purgeStream(w http.ResponseWriter, r *http.Request) {
	// Strict, because a selector that was dropped would purge everything
	var req jetstream.StreamPurgeRequest
	if !decodeConfig(w, r, &req) {
		return
	}
	n, err := a.mgr.PurgeStream(r.Context(), r.PathValue("name"), req)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"purged": n})
}

func (a *API) deleteStream(w http.ResponseWriter, r *http.Request) {
	if err := a.mgr.DeleteStream(r.Context(), r.PathValue("name")); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ============================================================================
// MESSAGES
// ============================================================================

func (a *API) streamMessages(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	start, _ := strconv.ParseUint(q.Get("start"), 10, 64)
	end, _ := strconv.ParseUint(q.Get("end"), 10, 64)
	max, _ := strconv.Atoi(q.Get("max"))
	if max <= 0 || max > defaultMsgLimit {
		max = defaultMsgLimit
	}

	var since time.Time
	if s := q.Get("since"); s != "" {
		var err error
		if since, err = time.Parse(time.RFC3339, s); err != nil {
			fail(w, errors.New("the start time is not a valid time"))
			return
		}
	}

	msgs, err := a.mgr.StreamMessageRange(r.Context(), r.PathValue("name"), start, end, since, q.Get("filter"), max)
	if err != nil {
		fail(w, err)
		return
	}

	out := make([]map[string]any, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, wireMsg(m))
	}
	writeJSON(w, http.StatusOK, out)
}

func (a *API) deleteStreamMsg(w http.ResponseWriter, r *http.Request) {
	seq, err := strconv.ParseUint(r.PathValue("seq"), 10, 64)
	if err != nil {
		fail(w, errors.New("bad message sequence"))
		return
	}
	if err := a.mgr.DeleteStreamMsg(r.Context(), r.PathValue("name"), seq); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *API) startTail(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ID     string `json:"id"`
		Filter string `json:"filter"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.ID == "" {
		fail(w, errors.New("a tail id is required"))
		return
	}
	if err := a.mgr.StartStreamTail(r.Context(), req.ID, r.PathValue("name"), req.Filter); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tailing": true})
}

func (a *API) stopTail(w http.ResponseWriter, r *http.Request) {
	a.mgr.StopStreamTail(r.PathValue("id"))
	writeJSON(w, http.StatusOK, map[string]any{"tailing": false})
}

// ============================================================================
// CONSUMERS
// ============================================================================

func (a *API) consumers(w http.ResponseWriter, r *http.Request) {
	list, err := a.mgr.Consumers(r.Context(), r.PathValue("name"))
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, list)
}

func (a *API) consumerInfo(w http.ResponseWriter, r *http.Request) {
	info, err := a.mgr.ConsumerInfo(r.Context(), r.PathValue("name"), r.PathValue("consumer"))
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, info)
}

func (a *API) createConsumer(w http.ResponseWriter, r *http.Request) {
	var cfg jetstream.ConsumerConfig
	if !decodeConfig(w, r, &cfg) {
		return
	}
	if err := a.mgr.CreateConsumer(r.Context(), r.PathValue("name"), cfg); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *API) updateConsumer(w http.ResponseWriter, r *http.Request) {
	var cfg jetstream.ConsumerConfig
	if !decodeConfig(w, r, &cfg) {
		return
	}
	if err := a.mgr.UpdateConsumer(r.Context(), r.PathValue("name"), cfg); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *API) deleteConsumer(w http.ResponseWriter, r *http.Request) {
	err := a.mgr.DeleteConsumer(r.Context(), r.PathValue("name"), r.PathValue("consumer"))
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *API) pauseConsumer(w http.ResponseWriter, r *http.Request) {
	var req struct {
		For time.Duration `json:"for"`
	}
	if !decode(w, r, &req) {
		return
	}
	if err := a.mgr.PauseConsumer(r.Context(), r.PathValue("name"), r.PathValue("consumer"), req.For); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *API) resumeConsumer(w http.ResponseWriter, r *http.Request) {
	if err := a.mgr.ResumeConsumer(r.Context(), r.PathValue("name"), r.PathValue("consumer")); err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (a *API) resetConsumer(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Seq uint64 `json:"seq"`
	}
	if !decode(w, r, &req) {
		return
	}
	seq, err := a.mgr.ResetConsumer(r.Context(), r.PathValue("name"), r.PathValue("consumer"), req.Seq)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"seq": seq})
}
