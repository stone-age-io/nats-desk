package api

import (
	"strings"
	"testing"

	"github.com/nats-io/nats.go/jetstream"
)

func TestConfigErrorsNameTheField(t *testing.T) {
	for _, tc := range []struct{ body, want string }{
		{`{"name":"A","max_mesages":10}`, `unknown field "max_mesages"`},
		{`{"name":"A","retention":"work_queue"}`, `"retention" cannot be "work_queue"`},
		{`{"name":"A","max_age":"7d"}`, `"max_age" cannot be "7d"`},
	} {
		var cfg jetstream.StreamConfig
		err := strictUnmarshal([]byte(tc.body), &cfg)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: got %v, want %q", tc.body, err, tc.want)
		}
	}

	var cfg jetstream.StreamConfig
	if err := strictUnmarshal([]byte(`{"name":"A","retention":"workqueue","max_age":5}`), &cfg); err != nil {
		t.Fatal(err)
	}
	if cfg.Name != "A" || cfg.Retention != jetstream.WorkQueuePolicy || cfg.MaxAge != 5 {
		t.Errorf("decoded %+v", cfg)
	}
}
