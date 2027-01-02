package monitor

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/nats-io/jsm.go/api"
	"github.com/nats-io/jsm.go/serverdata"
	"github.com/nats-io/nats-server/v2/server"
	"github.com/nats-io/nats.go"
)

// The account view is the free tier: no second connection, no system-account
// credentials, nothing to configure. The server auto-imports the $SYS
// services into every account, scoped so an account only ever learns about
// itself - which is exactly what makes them safe to enable by default. The
// JetStream one is part of the ordinary JetStream API.
const (
	accStatzSubj = "$SYS.REQ.ACCOUNT.PING.STATZ"
	accConnzSubj = "$SYS.REQ.ACCOUNT.PING.CONNZ"
	userInfoSubj = "$SYS.REQ.USER.INFO"
	jsInfoSubj   = "$JS.API.INFO"
)

var accTimeout = 3 * time.Second

// AccountView is what the data connection can tell you about your own account.
// Each part is reported separately, because a deployment may have turned any
// one of them off and a partial answer is more useful than an error.
type AccountView struct {
	User      json.RawMessage   `json:"user,omitempty"`
	JetStream json.RawMessage   `json:"jetstream,omitempty"`
	Statz     []json.RawMessage `json:"statz,omitempty"`
	Connz     []json.RawMessage `json:"connz,omitempty"`

	UserError      string `json:"user_error,omitempty"`
	JetStreamError string `json:"jetstream_error,omitempty"`
	StatzError     string `json:"statz_error,omitempty"`
	ConnzError     string `json:"connz_error,omitempty"`

	// Which of the connections is this app's
	ServerID string `json:"server_id"`
	ClientID uint64 `json:"client_id"`
}

// Account queries the app's own connection. Unlike everything else here it
// needs no configuration at all. The parts are asked for together, because
// one this user may not ask for only ends with its timeout.
func (m *Monitor) Account() (*AccountView, error) {
	nc, err := m.data.Conn()
	if err != nil {
		return nil, err
	}

	view := &AccountView{ServerID: nc.ConnectedServerId()}
	view.ClientID, _ = nc.GetClientID()
	log := api.NewDiscardLogger()

	gather := func(subject string, req any, into *[]json.RawMessage, failed *string) func() {
		return func() {
			// Every server in a cluster answers for the part it is holding
			replies, err := serverdata.DoReq(context.Background(), req, subject, 0, nc, accTimeout, log)
			if err != nil {
				*failed = err.Error()
				return
			}
			*into = raws(replies)
		}
	}
	var wg sync.WaitGroup
	for _, ask := range []func(){
		// Answered by the one server we are attached to
		func() {
			msg, err := nc.Request(userInfoSubj, nil, accTimeout)
			if err != nil {
				view.UserError = err.Error()
				return
			}
			view.User = msg.Data
		},
		func() { view.JetStream, view.JetStreamError = jetStreamInfo(nc) },
		gather(accStatzSubj, nil, &view.Statz, &view.StatzError),
		// With who each one logged in as, for those that gave no name
		gather(accConnzSubj, server.ConnzOptions{Username: true}, &view.Connz, &view.ConnzError),
	} {
		wg.Go(ask)
	}
	wg.Wait()
	return view, nil
}

// jetStreamInfo is the account's JetStream usage and limits, or why there
// are none to show.
func jetStreamInfo(nc *nats.Conn) (json.RawMessage, string) {
	msg, err := nc.Request(jsInfoSubj, nil, accTimeout)
	if errors.Is(err, nats.ErrNoResponders) {
		return nil, "JetStream is not enabled on this server"
	}
	if errors.Is(err, nats.ErrTimeout) {
		// A refused publish gets no answer either
		return nil, "No answer from JetStream. This login may not be allowed to ask: it needs to publish to " + jsInfoSubj
	}
	if err != nil {
		return nil, err.Error()
	}
	var reply struct {
		Error *struct {
			Description string `json:"description"`
		} `json:"error"`
	}
	if err := json.Unmarshal(msg.Data, &reply); err != nil {
		return nil, err.Error()
	}
	if reply.Error != nil {
		return nil, reply.Error.Description
	}
	return msg.Data, ""
}

func raws(in [][]byte) []json.RawMessage {
	out := make([]json.RawMessage, 0, len(in))
	for _, b := range in {
		out = append(out, json.RawMessage(b))
	}
	return out
}
