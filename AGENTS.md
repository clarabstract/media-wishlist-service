# media-wishlist-service

## Warn on breaking changes to the script contract

On 2026-11-09 the user was given the Connect description below for
the script that obtains items. It was written from the draft of
`spec/schema.graphql`. Before making any change to `spec/`
(including the `.draft.` files) that would break a script built
against it, stop and warn the user. Say what breaks, then wait for
a go-ahead. Additions that leave existing calls working need no
warning.

A change is breaking if it would:

- remove or rename a method, message, field or enum value
- change a field's type or number
- refuse a request that the baseline accepts
- change a behaviour listed under the baseline

### Baseline

```proto
syntax = "proto3";
package media_wishlist.v1;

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

message Item {
  string id = 1;
  string title = 2;
  ItemKind kind = 3;
  ItemStatus status = 4;
}

message ItemsRequest {
  repeated ItemStatus statuses = 1;
  optional int32 first = 2;
  optional string after = 3;
}
message ItemPage {
  repeated Item items = 1;
  optional string next = 2;
}

message MarkItemSearchingRequest { string id = 1; }
message MarkItemSearchingResponse { Item item = 1; }
message MarkItemObtainingRequest { string id = 1; }
message MarkItemObtainingResponse { Item item = 1; }
message MarkItemObtainedRequest { string id = 1; }
message MarkItemObtainedResponse { Item item = 1; }

service MediaWishlistService {
  rpc Items(ItemsRequest) returns (ItemPage);
  rpc MarkItemSearching(MarkItemSearchingRequest)
    returns (MarkItemSearchingResponse);
  rpc MarkItemObtaining(MarkItemObtainingRequest)
    returns (MarkItemObtainingResponse);
  rpc MarkItemObtained(MarkItemObtainedRequest)
    returns (MarkItemObtainedResponse);
}
```

Behaviours that are part of the baseline:

- The script credential can call these four methods.
- `Items` returns only items in the statuses asked for, a page at a
  time, and `next` is absent on the last page. Listing doesn't
  claim items.
- An item marked searching or obtaining can be marked either of the
  two again, any number of times, and repeating a mark is safe.
- Marking obtained is final: any later mark fails with
  `failed_precondition`.
- Nothing sets an item back to new.
- A mark on an id that doesn't exist fails with `not_found`.
- An item's `id` and `title` never change.

Not part of the baseline, because the description left them open:
what an empty `statuses` list returns, the default page size, and
how the framework turns schema names into package, service and
method names. Renaming an operation, field or enum value in the
schema still counts as breaking.
