// SPDX-License-Identifier: GPL-3.0-only WITH STruCpp-runtime-exception
// Copyright (c) 2025 Autonomy®
// This file is part of the STruC++ Runtime Library and is covered by the
// STruC++ Runtime Library Exception. See COPYING.RUNTIME for details.
/**
 * STruC++ Runtime - IEC Array Types
 *
 * This header provides IEC 61131-3 array types as C++ templates.
 * Arrays use 1-based indexing (IEC convention) and support element-level forcing.
 * Unlike MatIEC, individual array elements can be forced for debugging.
 */

#pragma once

#include <cstddef>   // offsetof, used by elements_field_offset()
#include <cstdint>
#include <initializer_list>
#include "iec_fault.hpp"
#if STRUCPP_HAS_EXCEPTIONS
#include <stdexcept>
#endif
#include "iec_var.hpp"

namespace strucpp_detail {
/** Fixed-size storage with the members the IEC arrays use: one `T[N]` member, the layout of `std::array<T, N>`. */
template <typename T, std::size_t N>
struct FixedArray {
    T elems[N > 0 ? N : 1];
    constexpr T& operator[](std::size_t i) noexcept { return elems[i]; }
    constexpr const T& operator[](std::size_t i) const noexcept { return elems[i]; }
    constexpr T* data() noexcept { return elems; }
    constexpr const T* data() const noexcept { return elems; }
    constexpr T* begin() noexcept { return elems; }
    constexpr T* end() noexcept { return elems + N; }
    constexpr const T* begin() const noexcept { return elems; }
    constexpr const T* end() const noexcept { return elems + N; }
    constexpr const T* cbegin() const noexcept { return elems; }
    constexpr const T* cend() const noexcept { return elems + N; }
    static constexpr std::size_t size() noexcept { return N; }
};
}  // namespace strucpp_detail

namespace strucpp {

// Array bounds specification
template<int64_t Lower, int64_t Upper>
struct ArrayBounds {
    static constexpr int64_t lower = Lower;
    static constexpr int64_t upper = Upper;
    static constexpr size_t size = static_cast<size_t>(Upper - Lower + 1);
    
    static constexpr bool in_bounds(int64_t index) noexcept {
        return index >= Lower && index <= Upper;
    }
};

// Single-dimensional array
// T is stored directly — caller controls wrapping (IECVar<INT_t> for elementary,
// bare StructName for composites whose fields already contain IECVar leaves).
template<typename T> class ArrayView1D;
template<typename T> class ArrayView2D;

template<typename T, typename Bounds>
class IEC_ARRAY_1D {
public:
    using element_type = T;
    using bounds_type = Bounds;
    using var_type = T;
    static constexpr size_t size = Bounds::size;

private:
    strucpp_detail::FixedArray<T, size> data_;

public:
    // `row := A2[3]`: the elements of a row of a larger array (IEC 61131-3
    // 6.5.3); the type check has made its bounds these.
    IEC_ARRAY_1D& operator=(const ArrayView1D<T>& row);
    IEC_ARRAY_1D(const IEC_ARRAY_1D&) = default;
    IEC_ARRAY_1D& operator=(const IEC_ARRAY_1D&) = default;

private:
    // Convert IEC 1-based index to 0-based internal index
    static constexpr size_t to_internal_index(int64_t index) noexcept {
        return static_cast<size_t>(index - Bounds::lower);
    }
    
public:
    // Default constructor - initializes all elements to default
    constexpr IEC_ARRAY_1D() noexcept : data_{} {}
    
    // Initializer list constructor
    template<typename U>
    constexpr IEC_ARRAY_1D(std::initializer_list<U> init) noexcept : data_{} {
        size_t i = 0;
        for (const auto& val : init) {
            if (i >= size) break;
            data_[i] = val;
            ++i;
        }
    }

    // Element-typed initializer list, for an array whose element is itself a
    // composite: `ARRAY[0..1] OF Row := [[1,2,3],[4,5,6]]`, and the nested
    // Array1D chain a 4+-dimensional array lowers to. The template above can't
    // serve these — `U` has nothing to deduce from a braced element — while
    // this overload lets each element convert through its own constructor.
    //
    // Not ambiguous with the template for a scalar list: `{1, 2, 3}` deduces
    // `U = int` exactly, whereas this overload would need a user-defined
    // conversion per element, so the template wins.
    constexpr IEC_ARRAY_1D(std::initializer_list<T> init) noexcept : data_{} {
        size_t i = 0;
        for (const auto& val : init) {
            if (i >= size) break;
            data_[i] = val;
            ++i;
        }
    }
    
    // Element access (1-based IEC indexing) - no bounds checking.
    // constexpr so &arr[i] is a constant expression — required by AVR
    // PROGMEM placement of the generated debug-pointer table.
    // generated_debug.cpp emits entries like
    //   { (void*)&g_config.foo.MY_ARRAY[i], TAG_DINT, 0 }
    // which would otherwise need dynamic initialization and avr-gcc
    // rejects `dynamic initialization put into program memory area`.
    constexpr var_type& operator[](int64_t index) noexcept {
        return data_[to_internal_index(index)];
    }

    constexpr const var_type& operator[](int64_t index) const noexcept {
        return data_[to_internal_index(index)];
    }
    
    // Bounds-checked access - throws std::out_of_range on invalid index
    var_type& at(int64_t index) {
        if (!Bounds::in_bounds(index)) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[to_internal_index(index)];
    }
    
    const var_type& at(int64_t index) const {
        if (!Bounds::in_bounds(index)) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[to_internal_index(index)];
    }
    
    // Iterators for range-based for loops
    auto begin() noexcept { return data_.begin(); }
    auto end() noexcept { return data_.end(); }
    auto begin() const noexcept { return data_.begin(); }
    auto end() const noexcept { return data_.end(); }
    auto cbegin() const noexcept { return data_.cbegin(); }
    auto cend() const noexcept { return data_.cend(); }
    
    // Size information
    static constexpr size_t length() noexcept { return size; }

    /**
     * The elements in memory order, and how many — the address of element
     * zero whatever the declared lower bound, and a rank-independent count.
     * A generic argument's descriptor is built from these. Bounds-checked
     * access is `at()`.
     */
    element_type* elements() noexcept { return data_.data(); }
    const element_type* elements() const noexcept { return data_.data(); }
    static constexpr size_t element_count() noexcept { return size; }

    /**
     * Byte offset of the first element's payload, which must stay 0 — the
     * counterpart of `IECVar::value_field_offset()`. A STRUCT member that is
     * an array adds this to its own offset (iec_typedesc.hpp); were the
     * storage to move behind a bookkeeping field, a walk would read that
     * field as element zero.
     */
    static constexpr size_t elements_field_offset() noexcept {
        return offsetof(IEC_ARRAY_1D, data_);
    }
    /** Byte offset of an element from the start of the array: the debugger
     *  addresses a VAR_IN_OUT's leaves by offset (debug_table.hpp IndirectRef). */
    static constexpr size_t element_offset(int64_t index) noexcept {
        return elements_field_offset() + to_internal_index(index) * sizeof(var_type);
    }
    static constexpr int64_t lower_bound(int = 1) noexcept { return Bounds::lower; }
    static constexpr int64_t upper_bound(int = 1) noexcept { return Bounds::upper; }
    
    // Raw data access (for interop)
    var_type* data() noexcept { return data_.data(); }
    const var_type* data() const noexcept { return data_.data(); }
};

// Multi-dimensional array (2D)
template<typename T, typename Bounds1, typename Bounds2>
class IEC_ARRAY_2D {
public:
    using element_type = T;
    using var_type = T;
    static constexpr size_t rows = Bounds1::size;
    static constexpr size_t cols = Bounds2::size;
    static constexpr size_t total_size = rows * cols;

private:
    strucpp_detail::FixedArray<T, total_size> data_;
    
    // Convert 2D IEC indices to linear internal index
    static constexpr size_t to_linear_index(int64_t i, int64_t j) noexcept {
        return static_cast<size_t>((i - Bounds1::lower) * cols + (j - Bounds2::lower));
    }
    
public:
    constexpr IEC_ARRAY_2D() noexcept : data_{} {}

    /** LOWER_BOUND and UPPER_BOUND (IEC 61131-3 Table 15) of dimension `dim`. */
    static constexpr int64_t lower_bound(int dim) noexcept {
        return dim == 2 ? Bounds2::lower : Bounds1::lower;
    }
    static constexpr int64_t upper_bound(int dim) noexcept {
        return dim == 2 ? Bounds2::upper : Bounds1::upper;
    }

    // Flat (row-major) initializer-list constructor — mirrors IEC_ARRAY_1D.
    // ST aggregate inits for a 2D array (e.g. `ARRAY[1..20,0..1] OF REAL := [..]`)
    // codegen to a flat brace list; fill row-major, ignoring any overflow.
    template<typename U>
    constexpr IEC_ARRAY_2D(std::initializer_list<U> init) noexcept : data_{} {
        size_t i = 0;
        for (const auto& val : init) {
            if (i >= total_size) break;
            data_[i] = val;
            ++i;
        }
    }

    // Row-nested initializer list — IEC 61131-3 Annex B.1.4.3 allows an
    // `array_initialization` as an element, which is the natural way to write a
    // 2D initializer: `ARRAY[0..1,0..2] OF INT := [[1,2,3],[4,5,6]]`.
    //
    // Each inner list fills one row from its own lower bound, so a short row
    // leaves the rest of that row at its default instead of shifting the next
    // row up — which is the difference from writing the same values flat.
    template<typename U>
    constexpr IEC_ARRAY_2D(std::initializer_list<std::initializer_list<U>> init) noexcept : data_{} {
        size_t row = 0;
        for (const auto& rowInit : init) {
            if (row >= rows) break;
            size_t col = 0;
            for (const auto& val : rowInit) {
                if (col >= cols) break;
                data_[row * cols + col] = val;
                ++col;
            }
            ++row;
        }
    }

    // The same for elements that are arrays or structures themselves
    // (`ARRAY[1..2, 0..1] OF ARRAY[0..2] OF INT`): see IEC_ARRAY_1D.
    constexpr IEC_ARRAY_2D(std::initializer_list<std::initializer_list<T>> init) noexcept : data_{} {
        size_t row = 0;
        for (const auto& rowInit : init) {
            if (row >= rows) break;
            size_t col = 0;
            for (const auto& val : rowInit) {
                if (col >= cols) break;
                data_[row * cols + col] = val;
                ++col;
            }
            ++row;
        }
    }

    // Element access (1-based IEC indexing) - no bounds checking.
    // constexpr so &arr(i, j) is a constant expression — see the
    // matching note on IEC_ARRAY_1D::operator[] above.
    constexpr var_type& operator()(int64_t i, int64_t j) noexcept {
        return data_[to_linear_index(i, j)];
    }

    constexpr const var_type& operator()(int64_t i, int64_t j) const noexcept {
        return data_[to_linear_index(i, j)];
    }
    
    // Bounds-checked access - throws std::out_of_range on invalid index
    var_type& at(int64_t i, int64_t j) {
        if (!Bounds1::in_bounds(i) || !Bounds2::in_bounds(j)) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[to_linear_index(i, j)];
    }
    
    const var_type& at(int64_t i, int64_t j) const {
        if (!Bounds1::in_bounds(i) || !Bounds2::in_bounds(j)) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[to_linear_index(i, j)];
    }
    
    // A row (IEC 61131-3 6.5.3: fewer subscripts than dimensions, `A2[2]` of
    // ARRAY [1..20, -2..2] is an ARRAY [-2..2]): a view of its elements, which
    // lie together. The index is checked as any subscript is.
    ArrayView1D<var_type> at(int64_t i);
    ArrayView1D<const var_type> at(int64_t i) const;

    // Size information
    static constexpr size_t dim1_size() noexcept { return rows; }
    static constexpr size_t dim2_size() noexcept { return cols; }
    static constexpr int64_t dim1_lower() noexcept { return Bounds1::lower; }
    static constexpr int64_t dim1_upper() noexcept { return Bounds1::upper; }
    static constexpr int64_t dim2_lower() noexcept { return Bounds2::lower; }
    static constexpr int64_t dim2_upper() noexcept { return Bounds2::upper; }
    
    // Raw data access
    var_type* data() noexcept { return data_.data(); }
    const var_type* data() const noexcept { return data_.data(); }
    
    // Iterators (linear traversal)
    auto begin() noexcept { return data_.begin(); }
    auto end() noexcept { return data_.end(); }
    auto begin() const noexcept { return data_.begin(); }
    auto end() const noexcept { return data_.end(); }

    /**
     * The elements in memory order, and how many — the address of element
     * zero whatever the declared lower bound, and a rank-independent count.
     * A generic argument's descriptor is built from these. Bounds-checked
     * access is `at()`.
     */
    element_type* elements() noexcept { return data_.data(); }
    const element_type* elements() const noexcept { return data_.data(); }
    static constexpr size_t element_count() noexcept { return total_size; }

    /**
     * Byte offset of the first element's payload, which must stay 0 — the
     * counterpart of `IECVar::value_field_offset()`. A STRUCT member that is
     * an array adds this to its own offset (iec_typedesc.hpp); were the
     * storage to move behind a bookkeeping field, a walk would read that
     * field as element zero.
     */
    static constexpr size_t elements_field_offset() noexcept {
        return offsetof(IEC_ARRAY_2D, data_);
    }
    /** Byte offset of an element from the start of the array: the debugger
     *  addresses a VAR_IN_OUT's leaves by offset (debug_table.hpp IndirectRef). */
    static constexpr size_t element_offset(int64_t i, int64_t j) noexcept {
        return elements_field_offset() + to_linear_index(i, j) * sizeof(var_type);
    }
};

// Multi-dimensional array (3D)
template<typename T, typename Bounds1, typename Bounds2, typename Bounds3>
class IEC_ARRAY_3D {
public:
    using element_type = T;
    using var_type = T;
    static constexpr size_t dim1 = Bounds1::size;
    static constexpr size_t dim2 = Bounds2::size;
    static constexpr size_t dim3 = Bounds3::size;
    static constexpr size_t total_size = dim1 * dim2 * dim3;

private:
    strucpp_detail::FixedArray<T, total_size> data_;
    
    static constexpr size_t to_linear_index(int64_t i, int64_t j, int64_t k) noexcept {
        return static_cast<size_t>(
            (i - Bounds1::lower) * dim2 * dim3 +
            (j - Bounds2::lower) * dim3 +
            (k - Bounds3::lower)
        );
    }
    
public:
    constexpr IEC_ARRAY_3D() noexcept : data_{} {}

    /** LOWER_BOUND and UPPER_BOUND (IEC 61131-3 Table 15) of dimension `dim`. */
    static constexpr int64_t lower_bound(int dim) noexcept {
        return dim == 3 ? Bounds3::lower : dim == 2 ? Bounds2::lower : Bounds1::lower;
    }
    static constexpr int64_t upper_bound(int dim) noexcept {
        return dim == 3 ? Bounds3::upper : dim == 2 ? Bounds2::upper : Bounds1::upper;
    }

    // Flat (row-major) initializer-list constructor — mirrors IEC_ARRAY_1D/2D.
    // ST aggregate inits for a 3D array codegen to a flat brace list; fill
    // row-major, ignoring any overflow.
    template<typename U>
    constexpr IEC_ARRAY_3D(std::initializer_list<U> init) noexcept : data_{} {
        size_t i = 0;
        for (const auto& val : init) {
            if (i >= total_size) break;
            data_[i] = val;
            ++i;
        }
    }

    // Plane/row-nested initializer list — the 3D form of the nested
    // `array_initialization` IEC allows as an element:
    // `ARRAY[0..1,0..1,0..1] OF INT := [[[1,2],[3,4]],[[5,6],[7,8]]]`.
    // Each level fills from its own lower bound, so a short inner list leaves
    // the remainder of that row at its default.
    template<typename U>
    constexpr IEC_ARRAY_3D(
        std::initializer_list<std::initializer_list<std::initializer_list<U>>> init) noexcept
        : data_{} {
        size_t i = 0;
        for (const auto& planeInit : init) {
            if (i >= dim1) break;
            size_t j = 0;
            for (const auto& rowInit : planeInit) {
                if (j >= dim2) break;
                size_t k = 0;
                for (const auto& val : rowInit) {
                    if (k >= dim3) break;
                    data_[i * dim2 * dim3 + j * dim3 + k] = val;
                    ++k;
                }
                ++j;
            }
            ++i;
        }
    }

    // Element access (IEC indexing) - no bounds checking.
    // constexpr so &arr(i, j, k) is a constant expression — see the
    // matching note on IEC_ARRAY_1D::operator[] above.
    constexpr var_type& operator()(int64_t i, int64_t j, int64_t k) noexcept {
        return data_[to_linear_index(i, j, k)];
    }

    constexpr const var_type& operator()(int64_t i, int64_t j, int64_t k) const noexcept {
        return data_[to_linear_index(i, j, k)];
    }

    // Bounds-checked access - throws std::out_of_range on invalid index.
    // This is what codegen emits for a subscript in a body, so it has to exist
    // at every rank, not just 1D/2D.
    var_type& at(int64_t i, int64_t j, int64_t k) {
        if (!Bounds1::in_bounds(i) || !Bounds2::in_bounds(j) || !Bounds3::in_bounds(k)) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[to_linear_index(i, j, k)];
    }

    const var_type& at(int64_t i, int64_t j, int64_t k) const {
        if (!Bounds1::in_bounds(i) || !Bounds2::in_bounds(j) || !Bounds3::in_bounds(k)) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[to_linear_index(i, j, k)];
    }

    // A row: one subscript names an array of the last two dimensions, two
    // subscripts one of the last (IEC 61131-3 6.5.3).
    ArrayView2D<var_type> at(int64_t i);
    ArrayView1D<var_type> at(int64_t i, int64_t j);

    // Size information
    static constexpr size_t size1() noexcept { return dim1; }
    static constexpr size_t size2() noexcept { return dim2; }
    static constexpr size_t size3() noexcept { return dim3; }
    static constexpr size_t dim1_size() noexcept { return dim1; }
    static constexpr size_t dim2_size() noexcept { return dim2; }
    static constexpr size_t dim3_size() noexcept { return dim3; }
    static constexpr int64_t dim1_lower() noexcept { return Bounds1::lower; }
    static constexpr int64_t dim1_upper() noexcept { return Bounds1::upper; }
    static constexpr int64_t dim2_lower() noexcept { return Bounds2::lower; }
    static constexpr int64_t dim2_upper() noexcept { return Bounds2::upper; }
    static constexpr int64_t dim3_lower() noexcept { return Bounds3::lower; }
    static constexpr int64_t dim3_upper() noexcept { return Bounds3::upper; }

    // Raw data access
    var_type* data() noexcept { return data_.data(); }
    const var_type* data() const noexcept { return data_.data(); }

    // Iterators (linear traversal)
    auto begin() noexcept { return data_.begin(); }
    auto end() noexcept { return data_.end(); }
    auto begin() const noexcept { return data_.begin(); }
    auto end() const noexcept { return data_.end(); }

    /**
     * The elements in memory order, and how many — the address of element
     * zero whatever the declared lower bound, and a rank-independent count.
     * A generic argument's descriptor is built from these. Bounds-checked
     * access is `at()`.
     */
    element_type* elements() noexcept { return data_.data(); }
    const element_type* elements() const noexcept { return data_.data(); }
    static constexpr size_t element_count() noexcept { return total_size; }

    /**
     * Byte offset of the first element's payload, which must stay 0 — the
     * counterpart of `IECVar::value_field_offset()`. A STRUCT member that is
     * an array adds this to its own offset (iec_typedesc.hpp); were the
     * storage to move behind a bookkeeping field, a walk would read that
     * field as element zero.
     */
    static constexpr size_t elements_field_offset() noexcept {
        return offsetof(IEC_ARRAY_3D, data_);
    }
    /** Byte offset of an element from the start of the array: the debugger
     *  addresses a VAR_IN_OUT's leaves by offset (debug_table.hpp IndirectRef). */
    static constexpr size_t element_offset(int64_t i, int64_t j, int64_t k) noexcept {
        return elements_field_offset() + to_linear_index(i, j, k) * sizeof(var_type);
    }
};

// Convenience type aliases
// Array1D<T, Lower, Upper> - e.g., Array1D<INT_t, 1, 10> for ARRAY[1..10] OF INT
template<typename T, int64_t Lower, int64_t Upper>
using Array1D = IEC_ARRAY_1D<T, ArrayBounds<Lower, Upper>>;

// Array2D<T, L1, U1, L2, U2> - e.g., Array2D<REAL_t, 1, 3, 1, 4> for ARRAY[1..3, 1..4] OF REAL
template<typename T, int64_t L1, int64_t U1, int64_t L2, int64_t U2>
using Array2D = IEC_ARRAY_2D<T, ArrayBounds<L1, U1>, ArrayBounds<L2, U2>>;

// Array3D<T, L1, U1, L2, U2, L3, U3>
template<typename T, int64_t L1, int64_t U1, int64_t L2, int64_t U2, int64_t L3, int64_t U3>
using Array3D = IEC_ARRAY_3D<T, ArrayBounds<L1, U1>, ArrayBounds<L2, U2>, ArrayBounds<L3, U3>>;

// A struct member's array payload offset is built from these — see
// iec_typedesc.hpp. Checked over a wrapped element and a bare composite
// element, the two forms codegen emits.
static_assert(Array1D<IECVar<int16_t>, 1, 10>::elements_field_offset() == 0,
              "Array1D storage must be first");
static_assert(Array2D<IECVar<int16_t>, 1, 3, 1, 4>::elements_field_offset() == 0,
              "Array2D storage must be first");
static_assert(Array3D<IECVar<int16_t>, 1, 2, 1, 2, 1, 2>::elements_field_offset() == 0,
              "Array3D storage must be first");

// =============================================================================
// Variable-Length Array Views (Phase 3.4)
// Type-erased array views for ARRAY[*] parameters in VAR_IN_OUT
// =============================================================================

// 1D ArrayView - type-erased wrapper for ARRAY[*] OF T
template<typename T>
class ArrayView1D {
    T* data_;
    int64_t lower_;
    int64_t upper_;

public:
    // Unbound view (an FB VAR_IN_OUT member before its first call): empty bounds, so every subscript faults.
    ArrayView1D() noexcept : data_(nullptr), lower_(0), upper_(-1) {}

    // Construct from any IEC_ARRAY_1D with matching element type
    // `data()`, not `&arr[lower]`: an empty array (ARRAY[1..0]) has no element
    // to index, and libstdc++'s zero-size std::array traps on operator[].
    template<typename Bounds>
    ArrayView1D(IEC_ARRAY_1D<T, Bounds>& arr)
        : data_(arr.data())
        , lower_(Bounds::lower)
        , upper_(Bounds::upper) {}

    // A run of elements with these bounds: a row of a larger array.
    ArrayView1D(T* data, int64_t lower, int64_t upper) noexcept
        : data_(data), lower_(lower), upper_(upper) {}

    ArrayView1D(const ArrayView1D&) = default;
    // A named view (an FB's VAR_IN_OUT member) is bound to another array.
    ArrayView1D& operator=(const ArrayView1D&) & = default;
    // A row, `A2[4] := A3[1, 2]`, takes the other's elements.
    ArrayView1D& operator=(const ArrayView1D& o) && {
        for (int64_t i = 0; i < length() && i < o.length(); ++i) data_[i] = o.data_[i];
        return *this;
    }
    // `A2[4] := row`: a row takes the elements of an array of its type.
    template<typename Bounds>
    ArrayView1D& operator=(const IEC_ARRAY_1D<T, Bounds>& arr) && {
        for (int64_t i = 0; i < length() && i < static_cast<int64_t>(Bounds::size); ++i) data_[i] = arr.data()[i];
        return *this;
    }

    T& operator[](int64_t index) noexcept {
        return data_[index - lower_];
    }

    const T& operator[](int64_t index) const noexcept {
        return data_[index - lower_];
    }

    // Bounds-checked access — the codegen emits .at() for all subscripts so an
    // out-of-range index raises a clean fault instead of corrupting memory.
    T& at(int64_t index) {
        if (index < lower_ || index > upper_) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[index - lower_];
    }

    const T& at(int64_t index) const {
        if (index < lower_ || index > upper_) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[index - lower_];
    }

    int64_t lower_bound(int = 1) const noexcept { return lower_; }
    int64_t upper_bound(int = 1) const noexcept { return upper_; }
    int64_t length() const noexcept { return upper_ - lower_ + 1; }

    // Every element set to v: a function's VAR_OUTPUT ARRAY[*] at the start
    // of each call (IEC 61131-3 6.6.2.1: a function stores no output).
    void fill(const T& v) {
        for (int64_t i = 0; i < length(); ++i) data_[i] = v;
    }
};

// 2D ArrayView - type-erased wrapper for ARRAY[*, *] OF T
template<typename T>
class ArrayView2D {
    T* data_;
    int64_t lower1_, upper1_;
    int64_t lower2_, upper2_;
    int64_t dim2_;

public:
    // Unbound view (an FB VAR_IN_OUT member before its first call): empty bounds, so every subscript faults.
    ArrayView2D() noexcept
        : data_(nullptr), lower1_(0), upper1_(-1), lower2_(0), upper2_(-1), dim2_(0) {}

    template<typename Bounds1, typename Bounds2>
    ArrayView2D(IEC_ARRAY_2D<T, Bounds1, Bounds2>& arr)
        : data_(arr.data())
        , lower1_(Bounds1::lower), upper1_(Bounds1::upper)
        , lower2_(Bounds2::lower), upper2_(Bounds2::upper)
        , dim2_(Bounds2::upper - Bounds2::lower + 1) {}

    // A block of rows with these bounds: a row of a three-dimensional array.
    ArrayView2D(T* data, int64_t lower1, int64_t upper1, int64_t lower2, int64_t upper2) noexcept
        : data_(data), lower1_(lower1), upper1_(upper1)
        , lower2_(lower2), upper2_(upper2), dim2_(upper2 - lower2 + 1) {}

    // A row, as IEC_ARRAY_2D::at(i).
    ArrayView1D<T> at(int64_t i) {
        if (i < lower1_ || i > upper1_) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return ArrayView1D<T>(data_ + (i - lower1_) * dim2_, lower2_, upper2_);
    }

    T& operator()(int64_t i, int64_t j) noexcept {
        return data_[(i - lower1_) * dim2_ + (j - lower2_)];
    }

    const T& operator()(int64_t i, int64_t j) const noexcept {
        return data_[(i - lower1_) * dim2_ + (j - lower2_)];
    }

    // Bounds-checked access — codegen emits .at(i, j) for 2D subscripts.
    T& at(int64_t i, int64_t j) {
        if (i < lower1_ || i > upper1_ || j < lower2_ || j > upper2_) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[(i - lower1_) * dim2_ + (j - lower2_)];
    }

    const T& at(int64_t i, int64_t j) const {
        if (i < lower1_ || i > upper1_ || j < lower2_ || j > upper2_) {
#if STRUCPP_HAS_EXCEPTIONS
            throw std::out_of_range("Array index out of bounds");
#else
            iec_runtime_fault(IecFault::ArrayBounds);
#endif
        }
        return data_[(i - lower1_) * dim2_ + (j - lower2_)];
    }

    int64_t lower_bound(int dim) const noexcept { return dim == 1 ? lower1_ : lower2_; }
    int64_t upper_bound(int dim) const noexcept { return dim == 1 ? upper1_ : upper2_; }

    // Every element set to v, as ArrayView1D::fill.
    void fill(const T& v) {
        const int64_t n = (upper1_ - lower1_ + 1) * dim2_;
        for (int64_t i = 0; i < n; ++i) data_[i] = v;
    }
};

template<typename T, typename Bounds>
IEC_ARRAY_1D<T, Bounds>& IEC_ARRAY_1D<T, Bounds>::operator=(const ArrayView1D<T>& row) {
    for (int64_t i = 0; i < static_cast<int64_t>(size) && i < row.length(); ++i) data_[i] = row[row.lower_bound() + i];
    return *this;
}

// Rows of the fixed arrays (declared in the classes above, defined here, where the views are complete).
template<typename T, typename Bounds1, typename Bounds2>
ArrayView1D<T> IEC_ARRAY_2D<T, Bounds1, Bounds2>::at(int64_t i) {
    if (!Bounds1::in_bounds(i)) {
#if STRUCPP_HAS_EXCEPTIONS
        throw std::out_of_range("Array index out of bounds");
#else
        iec_runtime_fault(IecFault::ArrayBounds);
#endif
    }
    return ArrayView1D<T>(data_.data() + (i - Bounds1::lower) * cols, Bounds2::lower, Bounds2::upper);
}

template<typename T, typename Bounds1, typename Bounds2>
ArrayView1D<const T> IEC_ARRAY_2D<T, Bounds1, Bounds2>::at(int64_t i) const {
    if (!Bounds1::in_bounds(i)) {
#if STRUCPP_HAS_EXCEPTIONS
        throw std::out_of_range("Array index out of bounds");
#else
        iec_runtime_fault(IecFault::ArrayBounds);
#endif
    }
    return ArrayView1D<const T>(data_.data() + (i - Bounds1::lower) * cols, Bounds2::lower, Bounds2::upper);
}

template<typename T, typename Bounds1, typename Bounds2, typename Bounds3>
ArrayView2D<T> IEC_ARRAY_3D<T, Bounds1, Bounds2, Bounds3>::at(int64_t i) {
    if (!Bounds1::in_bounds(i)) {
#if STRUCPP_HAS_EXCEPTIONS
        throw std::out_of_range("Array index out of bounds");
#else
        iec_runtime_fault(IecFault::ArrayBounds);
#endif
    }
    return ArrayView2D<T>(data_.data() + (i - Bounds1::lower) * dim2 * dim3,
                          Bounds2::lower, Bounds2::upper, Bounds3::lower, Bounds3::upper);
}

template<typename T, typename Bounds1, typename Bounds2, typename Bounds3>
ArrayView1D<T> IEC_ARRAY_3D<T, Bounds1, Bounds2, Bounds3>::at(int64_t i, int64_t j) {
    if (!Bounds1::in_bounds(i) || !Bounds2::in_bounds(j)) {
#if STRUCPP_HAS_EXCEPTIONS
        throw std::out_of_range("Array index out of bounds");
#else
        iec_runtime_fault(IecFault::ArrayBounds);
#endif
    }
    return ArrayView1D<T>(data_.data() + ((i - Bounds1::lower) * dim2 + (j - Bounds2::lower)) * dim3,
                          Bounds3::lower, Bounds3::upper);
}

/**
 * `SIZEOF` on a variable-length array parameter — the data, not the view.
 *
 * Without these it falls to the generic `IEC_SIZEOF(const T&)` and reports
 * `sizeof(ArrayView1D<T>)`: one number for every element type and length.
 * Counting from the caller's bounds instead reports the physical footprint, as
 * a fixed-bound array of the same shape does.
 */
template <typename T>
inline uint32_t IEC_SIZEOF(const ArrayView1D<T>& v) noexcept {
    const int64_t n = v.length();
    return static_cast<uint32_t>((n > 0 ? n : 0) * static_cast<int64_t>(sizeof(T)));
}

template <typename T>
inline uint32_t IEC_SIZEOF(const ArrayView2D<T>& v) noexcept {
    const int64_t d1 = v.upper_bound(1) - v.lower_bound(1) + 1;
    const int64_t d2 = v.upper_bound(2) - v.lower_bound(2) + 1;
    const int64_t n = (d1 > 0 && d2 > 0) ? d1 * d2 : 0;
    return static_cast<uint32_t>(n * static_cast<int64_t>(sizeof(T)));
}

}  // namespace strucpp
