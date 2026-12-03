# media-wishlist-service

## Warn on breaking changes to the script contract

The script that obtains items is built against the Connect contract
below. It is `contract/media_wishlist.proto`, as connect-surface's
generator writes it from `spec/` (`npm run contract`), and `npm test`
checks that this copy and the file are the same. Before making any
change to `spec/` (including the `.draft.` files), to the contract's
lock file or to the handlers that would break a script built against
it, stop and warn the user. Say what breaks, then wait for a go-ahead.
Additions that leave existing calls working need no warning.

A change is breaking if it would:

- remove or rename a method, message, field or enum value
- change a field's type or number
- refuse a request that the baseline accepts
- change a behaviour listed under the baseline

History: the first baseline, given to the user on 2026-11-09, was
written by hand from the draft of `spec/schema.graphql`. On 2026-12-02
the user approved replacing it with the generated contract below. What
changed for a script then: `Items` returns `ItemsResponse`, not
`ItemPage`; `statuses` is a `StatusesList` message holding the list in
`items`; `first`, `after` and `next` are `google.protobuf` wrapper
types; each response holds its item in a message nested in it rather
than a shared `Item`; and `AddItem`, `RemoveItem` and
`MarkItemObtained` take an optional `idempotency_key`. Method names,
enum values and the four item fields (`id`, `title`, `kind`, `status`,
numbers 1 to 4) did not change.

### Baseline

```proto
syntax = "proto3";
package media_wishlist.v1;

import "google/protobuf/wrappers.proto";

service MediaWishlistService {
  // Saves an item under its title, marked new. If an item with exactly that title is already on the list, nothing changes and the existing item comes back with its status.
  rpc AddItem(AddItemRequest) returns (AddItemResponse) {}

  // Lists wishlist items with their kinds and statuses: every item, or only those in the statuses asked for and no others.
  rpc Items(ItemsRequest) returns (ItemsResponse) {
    option idempotency_level = NO_SIDE_EFFECTS;
  }

  // Marks an item obtained. Its status never changes after this; the only way to correct it is to remove it.
  rpc MarkItemObtained(MarkItemObtainedRequest) returns (MarkItemObtainedResponse) {}

  // Marks an item as being obtained. Refused once it is obtained.
  rpc MarkItemObtaining(MarkItemObtainingRequest) returns (MarkItemObtainingResponse) {}

  // Marks an item as being searched for. Refused once it is obtained.
  rpc MarkItemSearching(MarkItemSearchingRequest) returns (MarkItemSearchingResponse) {}

  // Removes an item, whatever its status. Its title is free again, so it can be added again as new.
  rpc RemoveItem(RemoveItemRequest) returns (RemoveItemResponse) {}
}

message AddItemRequest {
  string title = 1;
  ItemKind kind = 2;
  google.protobuf.StringValue idempotency_key = 3;
}

message ItemsRequest {
  message StatusesList {
    repeated ItemStatus items = 1;
  }
  StatusesList statuses = 1;
  google.protobuf.Int32Value first = 2;
  google.protobuf.StringValue after = 3;
}

message MarkItemObtainedRequest {
  string id = 1;
  google.protobuf.StringValue idempotency_key = 2;
}

message MarkItemObtainingRequest {
  string id = 1;
}

message MarkItemSearchingRequest {
  string id = 1;
}

message RemoveItemRequest {
  string id = 1;
  google.protobuf.StringValue idempotency_key = 2;
}

message AddItemResponse {
  message Item {
    string id = 1;
    string title = 2;
    ItemKind kind = 3;
    ItemStatus status = 4;
  }
  Item item = 1;
}

message ItemsResponse {
  message Items {
    string id = 1;
    string title = 2;
    ItemKind kind = 3;
    ItemStatus status = 4;
  }
  repeated Items items = 1;
  google.protobuf.StringValue next = 2;
}

message MarkItemObtainedResponse {
  message Item {
    string id = 1;
    string title = 2;
    ItemKind kind = 3;
    ItemStatus status = 4;
  }
  Item item = 1;
}

message MarkItemObtainingResponse {
  message Item {
    string id = 1;
    string title = 2;
    ItemKind kind = 3;
    ItemStatus status = 4;
  }
  Item item = 1;
}

message MarkItemSearchingResponse {
  message Item {
    string id = 1;
    string title = 2;
    ItemKind kind = 3;
    ItemStatus status = 4;
  }
  Item item = 1;
}

message RemoveItemResponse {
  google.protobuf.StringValue id = 1;
}

// The item is already obtained.
message AlreadyObtained {
  string message = 1;
}

// The record the operation addresses doesn't exist.
message NotFound {
  string message = 1;
}

// The item is obtained, so it can't be marked obtaining.
message ObtainingAfterObtained {
  string message = 1;
}

// The item is obtained, so it can't be marked searching.
message SearchingAfterObtained {
  string message = 1;
}

// An item with exactly this title is already on the list. Nothing changed; the existing item comes with its current status.
message TitleTaken {
  message Item {
    string id = 1;
    string title = 2;
    ItemKind kind = 3;
    ItemStatus status = 4;
  }
  string message = 1;
  Item item = 2;
}

enum ItemKind {
  ITEM_KIND_UNSPECIFIED = 0;
  ITEM_KIND_MOVIE = 1;
  ITEM_KIND_SHOW = 2;
  ITEM_KIND_GAME = 3;
}

enum ItemStatus {
  ITEM_STATUS_UNSPECIFIED = 0;
  ITEM_STATUS_NEW = 1;
  ITEM_STATUS_SEARCHING = 2;
  ITEM_STATUS_OBTAINING = 3;
  ITEM_STATUS_OBTAINED = 4;
}
```

Behaviours that are part of the baseline:

- The script credential can call `Items`, `MarkItemSearching`,
  `MarkItemObtaining` and `MarkItemObtained`. `AddItem` and
  `RemoveItem` are in the contract but refuse it with
  `permission_denied`.
- `Items` returns only items in the statuses asked for, a page at a
  time, and `next` is absent on the last page. Listing doesn't
  claim items.
- An item marked searching or obtaining can be marked either of the
  two again, any number of times, and repeating a mark is safe.
- Marking obtained is final: any later mark fails with
  `failed_precondition`, with the operation's error type
  (`SearchingAfterObtained`, `ObtainingAfterObtained`,
  `AlreadyObtained`) as the error detail.
- Nothing sets an item back to new.
- A mark on an id that doesn't exist fails with `not_found`, with a
  `NotFound` detail.
- An item's `id` and `title` never change.
- Calls go over the Connect protocol or gRPC-Web, on HTTP/1.1.

Not part of the baseline: what a `StatusesList` with no items returns
(no items today; leaving `statuses` unset returns every item), the
default page size (50) and the most items a page holds (100), the
error messages' wording, and what an id that isn't an id at all
returns (`invalid_argument` today).
