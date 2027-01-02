package api

import (
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"

	"github.com/stone-age-io/nats-desk/internal/natsconn"
)

func wireMsg(m *natsconn.StreamMsg) map[string]any {
	return map[string]any{
		"seq":     m.Seq,
		"subject": m.Subject,
		"data":    base64.StdEncoding.EncodeToString(m.Data),
		"time":    m.Time,
		"headers": m.Headers,
	}
}

func (a *API) problems(w http.ResponseWriter, r *http.Request) {
	out, err := a.mgr.Problems(r.Context(), r.URL.Query().Get("live") != "")
	answer(w, out, err)
}

func (a *API) endlessConsumers(w http.ResponseWriter, r *http.Request) {
	out, err := a.mgr.EndlessConsumers(r.Context())
	answer(w, out, err)
}

// streamMsg answers null for a message the stream no longer has. That is an
// ordinary thing to find, not a failure.
func (a *API) streamMsg(w http.ResponseWriter, r *http.Request) {
	seq, err := strconv.ParseUint(r.PathValue("seq"), 10, 64)
	if err != nil {
		fail(w, errors.New("bad message sequence"))
		return
	}
	m, err := a.mgr.StreamMessage(r.Context(), r.PathValue("name"), seq)
	if err != nil || m == nil {
		answer(w, nil, err)
		return
	}
	writeJSON(w, http.StatusOK, wireMsg(m))
}

func (a *API) resendStreamMsg(w http.ResponseWriter, r *http.Request) {
	seq, err := strconv.ParseUint(r.PathValue("seq"), 10, 64)
	if err != nil {
		fail(w, errors.New("bad message sequence"))
		return
	}
	out, err := a.mgr.ResendMsg(r.Context(), r.PathValue("name"), seq)
	answer(w, out, err)
}
