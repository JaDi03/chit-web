package main

import (
	"errors"
	"time"

	"github.com/JaDi03/chit/agent"
	"github.com/JaDi03/chit/chain"
)

// errBusy means other visits held the session account longer than a visitor
// should wait.
var errBusy = errors.New("sandbox: busy")

// serialChain sends one transaction at a time: every visit signs with the
// same session account, and two transactions at once would carry the same
// sequence number.
type serialChain struct {
	inner agent.Chain
	slot  chan struct{}
	wait  time.Duration
}

func newSerialChain(inner agent.Chain, wait time.Duration) *serialChain {
	return &serialChain{inner: inner, slot: make(chan struct{}, 1), wait: wait}
}

func (c *serialChain) take() error {
	t := time.NewTimer(c.wait)
	defer t.Stop()
	select {
	case c.slot <- struct{}{}:
		return nil
	case <-t.C:
		return errBusy
	}
}

func (c *serialChain) give() { <-c.slot }

func (c *serialChain) GetChannel(id uint64) (chain.Channel, error) {
	return c.inner.GetChannel(id)
}

func (c *serialChain) OpenedChannel(txHash string) (uint64, error) {
	return c.inner.OpenedChannel(txHash)
}

func (c *serialChain) OpenChannel(pubKey []byte, splits string, expiresAt, deposit int64, onSigned func(string) error) (uint64, error) {
	if err := c.take(); err != nil {
		return 0, err
	}
	defer c.give()
	return c.inner.OpenChannel(pubKey, splits, expiresAt, deposit, onSigned)
}

func (c *serialChain) Close(id uint64, cumulative int64, sig []byte) (string, error) {
	if err := c.take(); err != nil {
		return "", err
	}
	defer c.give()
	return c.inner.Close(id, cumulative, sig)
}

func (c *serialChain) Reclaim(id uint64, cumulative int64, sig []byte) (string, error) {
	if err := c.take(); err != nil {
		return "", err
	}
	defer c.give()
	return c.inner.Reclaim(id, cumulative, sig)
}
