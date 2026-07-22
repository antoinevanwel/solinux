#ifndef NET_H
#define NET_H

#include "virtio.h"

/* Userspace NAT gateway for the guest NIC (see net.c). */
void net_init(EthernetDevice *eth);
void net_input(const uint8_t *frame, int len);
void net_poll(void);

#endif
